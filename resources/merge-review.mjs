// Read-only Agent SDK review of one merged range, billed to CAMP_CONSOLE_KEY (never the subscription).
// Usage: node merge-review.mjs <treeDir> <sdkDir> [maxBudgetUsd]. .merge-review/ holds review metadata.
// Prints REVIEW_BEGIN/REVIEW_END and one CREDITS_USAGE line; never prints the key.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MODEL = 'claude-sonnet-5-5';
const MAX_TURNS = 40;
const DEFAULT_MAX_BUDGET_USD = 0.5;
const key = process.env.CAMP_CONSOLE_KEY;
const [tree, sdkDir, budgetArg] = process.argv.slice(2);
const MAX_BUDGET_USD = Number(budgetArg) > 0 ? Number(budgetArg) : DEFAULT_MAX_BUDGET_USD;
if (!key || !tree || !sdkDir) { console.log('usage: need CAMP_CONSOLE_KEY, treeDir, sdkDir'); process.exit(2); }

const home = join(tree, '.review-home');
mkdirSync(join(home, '.claude'), { recursive: true });
// Empty HOME and config dir: no OAuth or subscription credential can be found.
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
  ANTHROPIC_API_KEY: key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
const systemPrompt = 'You are a careful code reviewer. You can only read files (Read, Grep, Glob). ' +
  'Report real defects only: bugs, missed edge cases, test gaps that let a regression through. ' +
  'For each: file:line, what breaks, how to reproduce. Number findings, most severe first. Say plainly if you find nothing. Be concise. ' +
  'End your answer with ONE fenced json block, exactly this shape: {"findings":[{"severity":"blocking","text":"file:line what breaks"}]}. ' +
  'severity is required on every finding: "blocking" (a correctness bug, a crash, data loss, or a test that does not test what it claims) or "non-blocking" (cosmetic, docs, minor coverage). ' +
  'Add "noCodeChange": true to a blocking finding that needs no commit to settle (evidence, a card or brief fix). ' +
  'With nothing to report, emit {"findings":[]}.';
const FINDINGS_SCHEMA = { type: 'object', additionalProperties: false, required: ['findings'], properties: { findings: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['severity', 'text'],
  properties: { severity: { enum: ['blocking', 'non-blocking'] }, text: { type: 'string' },
    // Card 3437: a design review tags each finding's scope (see designReviewPrompt); a merge review leaves it out.
    scope: { enum: ['fix', 'new', 'outside'] },
    // A design review's blocking finding names the state and the wrong outcome; one without it is dropped as a nit.
    scenario: { type: 'string' },
    // A blocking finding settled without a commit, so its send-back lets the next done stay at the same head.
    noCodeChange: { type: 'boolean' } } } } } };
const diffPrompt = 'Review the change in .merge-review/COMMIT.diff. The working directory contains only changed files present at the merged head. ' +
  '.merge-review/CHANGED_FILES.txt lists changed paths, including deleted paths that have no file to read. ' +
  'Read every available changed file for context, then output your findings and a one-line verdict. ' +
  'When .merge-review/CARD.md exists, it is the card this change was made for: check each step it asks for against the diff. ' +
  'A step the diff does not do, or whose tests do not exercise the behaviour the step asks for (calling the changed code, not only matching its source text), is blocking; ' +
  'a step listed as declared without a test is not a finding for that reason alone. ' +
  'Deflake bar: when the CARD.md id or title starts with "deflake" (any case), a forced-delay or stress repro that fails on the parent, ' +
  'or a named race replaced by a deterministic wait (a sleep turned into polling on state), is enough proof. ' +
  'A missing proof that the natural flake shows on the parent, or a repro called synthetic, is a "non-blocking" finding at most, never "blocking". ' +
  'Still "blocking" on a deflake card: weakened or skipped assertions, or a new fixed sleep (see test/no-fixed-sleeps.test.cjs). ' +
  'Visual approval bar: when CARD.md says "Lime approved the visual change from an embedded review image", his approval of the stills is the proof of the look. A finding that only says no check shows the symptom on the parent (a coverage-only finding) is "non-blocking" at most. ' +
  'Still "blocking": broken code, a compile error, a wrong file, or a regression outside the approved look.';
// A design review (card 2228) brings its own prompt; the table and brief are in it.
const promptFile = join(tree, '.merge-review', 'PROMPT.md');
const prompt = existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : diffPrompt;
const req = createRequire(join(sdkDir, 'package.json'));
const { query } = await import(pathToFileURL(req.resolve('@anthropic-ai/claude-agent-sdk')).href);
try {
  for await (const m of query({ prompt, options: { model: MODEL, cwd: tree, env, systemPrompt,
      tools: ['Read', 'Grep', 'Glob'], allowedTools: ['Read', 'Grep', 'Glob'],
      disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task'],
      permissionMode: 'dontAsk', settingSources: [], maxTurns: MAX_TURNS, maxBudgetUsd: MAX_BUDGET_USD, persistSession: false,
      outputFormat: { type: 'json_schema', schema: FINDINGS_SCHEMA } } })) {
    if (m.type !== 'result') continue;
    const structured = Array.isArray(m.structured_output?.findings) ? m.structured_output : undefined;
    if (structured) console.log('REVIEW_FINDINGS ' + JSON.stringify(structured));
    const prose = m.result || (structured ? (structured.findings.map((f, i) => (i + 1) + '. ' + f.text).join('\n') || 'No defects found.') : '');
    console.log('REVIEW_BEGIN\n' + prose + '\nREVIEW_END');
    console.log('CREDITS_USAGE ' + JSON.stringify({ route: 'agent-sdk-merge-review', model: MODEL, subtype: m.subtype,
      is_error: m.is_error, num_turns: m.num_turns, ...(m.usage ?? {}), cost_usd: m.total_cost_usd }));
  }
} catch (e) { console.log('CREDITS_USAGE ' + JSON.stringify({ route: 'agent-sdk-merge-review', error: String(e.message).slice(0, 300) })); process.exit(1); }
