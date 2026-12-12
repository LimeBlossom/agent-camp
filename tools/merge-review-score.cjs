#!/usr/bin/env node
'use strict';
// Scorecard for the credits merge reviews. The Boss sets a verdict per finding; Camp's reports count them.
//   node tools/merge-review-score.cjs list                      findings and their verdicts (reads HIVE_ROOT)
//   node tools/merge-review-score.cjs set <id> real|false|fixed|unjudged [--missed | --card <follow-up id> --out-of-scope <reason>]
// --missed marks a real finding the reviewer of record did not catch; --card names the follow-up card that fixes it,
// which is only for a finding outside the card's scope, so it needs --out-of-scope (card 2409). An in-scope finding is
// fixed on the card itself and then set fixed.
// A real verdict needs one of the two, and the script refuses it before anything is queued.
// The harness checks the same rule (src/main/reviewVerdictRules.cjs).
// A worker cannot write the hive root, so `set` queues a review-verdicts message in $AGENT_DIR/outbox
// and the harness writes the verdicts file when it routes the message.
const fs = require('node:fs');
const path = require('node:path');
const { reviewVerdictsRequest } = require('../src/main/reviewVerdictRules.cjs');

const VERDICTS = ['real', 'false', 'fixed', 'unjudged'];
const FINDINGS_FILE = 'merge-review-scorecard.json';
const VERDICTS_FILE = 'merge-review-verdicts.json';
const REVIEW_VERDICTS_ACT = 'review-verdicts';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// The value after a flag: undefined when the flag is absent, null when it has no value.
function flagValue(flags, name) {
  const i = flags.indexOf(name);
  if (i < 0) return undefined;
  const v = flags[i + 1];
  return v && !v.startsWith('--') ? v : null;
}

function queueVerdict(outboxDir, id, body) {
  fs.mkdirSync(outboxDir, { recursive: true });
  const name = `review-verdict-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const msg = { to: 'harness', act: REVIEW_VERDICTS_ACT, subject: `review verdict ${id}`, body };
  const tmp = path.join(outboxDir, `.${name}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(msg, null, 1));
  fs.renameSync(tmp, path.join(outboxDir, name));
}

// outboxDir is $AGENT_DIR/outbox when run from a worker; `list` never needs it.
function run(argv, root, out, outboxDir) {
  const [cmd, id, verdict, ...flags] = argv;
  const findings = readJson(path.join(root, FINDINGS_FILE), []);
  const verdicts = readJson(path.join(root, VERDICTS_FILE), {});
  if (cmd === 'list') {
    for (const f of findings) {
      const v = verdicts[f.id] || {};
      out(`${f.id}  [${v.verdict || 'unjudged'}${v.missed ? ', missed by reviewer of record' : ''}]  ${f.text}`);
    }
    return 0;
  }
  if (cmd === 'set' && id && VERDICTS.includes(verdict)) {
    if (!outboxDir) { out('AGENT_DIR is not set: run set from a worker session so the verdict can be queued'); return 2; }
    if (!findings.some((f) => f.id === id)) { out(`unknown finding ${id}`); return 1; }
    const missed = flags.includes('--missed');
    const card = flagValue(flags, '--card');
    if (card === null) { out('--card needs a follow-up card id'); return 2; }
    const outOfScope = flagValue(flags, '--out-of-scope');
    if (outOfScope === null) { out('--out-of-scope needs the reason the finding lies outside the card'); return 2; }
    if (verdict === 'real' && !missed && !card) {
      out(`${id} real needs --missed (the reviewer of record did not catch it) or --card <follow-up id> --out-of-scope <reason>; nothing queued`);
      return 2;
    }
    if (card && !(outOfScope && outOfScope.trim())) {
      out(`${id}: --card is only for a finding outside the card's scope, so it needs --out-of-scope <reason>; an in-scope finding is fixed on the card and set fixed. Nothing queued`);
      return 2;
    }
    const entry = { verdict, ...(missed ? { missed: true } : {}), ...(card ? { card, outOfScope: outOfScope.trim() } : {}) };
    const body = { verdicts: { [id]: entry } };
    const check = reviewVerdictsRequest(body, [id]);
    if (!check.ok) { out(`refused: ${check.error}; nothing queued`); return 1; }
    queueVerdict(outboxDir, id, body);
    out(`${id} -> ${verdict} (queued for the harness)`);
    return 0;
  }
  out(`usage: merge-review-score.cjs list | set <id> ${VERDICTS.join('|')} [--missed | --card <id> --out-of-scope <reason>]`);
  return 2;
}

module.exports = { run, VERDICTS, FINDINGS_FILE, VERDICTS_FILE, REVIEW_VERDICTS_ACT };
if (require.main === module) {
  const root = process.env.HIVE_ROOT;
  if (!root) { console.error('HIVE_ROOT is not set'); process.exit(2); }
  const agentDir = process.env.AGENT_DIR;
  process.exit(run(process.argv.slice(2), root, console.log, agentDir ? path.join(agentDir, 'outbox') : undefined));
}
