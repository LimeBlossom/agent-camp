# Why worker subagents ran on the worker's model (card task-20261208234854-2498)

Evidence (transcripts under ~/.claude/projects/-home-<user>--hive-scratch-*/*/subagents/*.meta.json):
built-in `Explore` subagents carry `model: claude-opus-5-5, modelNotNamed: true` under Opus workers (17 runs)
and `claude-sonnet-5-5` under Sonnet workers (6), while `general-purpose`, `code-investigator` and `comment-judge`
run on Sonnet. So an unnamed subagent model followed the worker for Explore; nothing in Camp set one.

Code path: `workerContextEnv` (src/main/workerLaunch.ts) was the only per-worker Claude env and carried just
`CLAUDE_CODE_AUTO_COMPACT_WINDOW`; `buildPtyEnv` (src/main/ptyEnv.ts) strips inherited `CLAUDE_CODE_*` markers
(only CONFIG_DIR, OAUTH_TOKEN, USE_BEDROCK, USE_VERTEX kept), and src/main/index.ts:3904 applies
`workerContextEnv` as the last per-agent layer. Lime's ~/.claude/settings.json `env` is the only other source
of CLAUDE_CODE_SUBAGENT_MODEL, so Camp never guaranteed it.

Fix: workers now launch with `CLAUDE_CODE_SUBAGENT_MODEL=sonnet` (`WORKER_SUBAGENT_MODEL`). The local engine
still overrides it with its own model afterwards (localSpawnEnv). The cheap-model helper of card 2479 is a separate
route and is untouched.

Correction (card task-20261222153213-708): the launch env alone did not guarantee it. The `env` block of
~/.claude/settings.json overrides the process env, so the user's value won. `withSettingsEnv`
(src/main/launchSettingsEnv.ts) now also puts every CLAUDE_CODE_* launch value in the `--settings` env, which
outranks both.
