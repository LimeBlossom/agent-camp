# Camp principles

House rules drawn from Camp's own commits. Check a fix, and any spec handed to a subagent, against each line before committing.

1. **Give processes to Camp.** Lime, 2026-12-19: "automated processing beats agentic work." A job a rule can decide (filing, routing, cleanup, a check) belongs in harness code, not in a prompt line or an agent's to-do. Example: `fbbe6c9c7`, `076a41905` (the harness moves the card to the vault keeper; agent filings had fallen from 190 to 14 a week).
2. **Count from Camp's own log before changing anything.** The commit names the measurement. Examples: `562ef00bf` (76 of 119 titles), `8ebe4d116` (tools unused in 2,235 starts).
3. **A log line nobody acts on is not a fix.** Make the limit real or send it to someone who acts. Examples: `a53fc8b10`, `0f09d5a6e`.
4. **Refuse at the boundary so the mistake has no spelling.** Examples: `562ef00bf`, `819231c0b` (the caller cannot pass the Boss check alone).
5. **The harness owns state changes and reuses the card pathway.** No new side channel when a card field or stage will do. Outside sessions propose or report; they never write the hive. Example: `076a41905` (the keeper is started on the closed card; `0b7859aa5` had mailed it instead).
6. **Decide from state, never from the wall clock.** Tests wait on what they assert, not on sleeps or deadlines; cleanup asks whether the owner is alive, not how old a folder is. `test/no-fixed-sleeps.test.cjs` fails any new fixed sleep in test code. Examples: `26e995b70`, `fd5029363`.
7. **Fix the class, not the instance.** Prefer one helper plus a test that fails on any bypass over patching the call sites found so far. Example: `fd5029363` (a behavioral guard over the whole suite).
8. **A new test fails on the parent,** seeded from real log rows where they exist. Example: `f6766968f`.
9. **Side work degrades, it never fails the main path,** and an uncertain guard fails closed. Examples: `fbbe6c9c7`, `f6766968f`.
10. **Cost every agent context.** A change to how an agent starts, wakes, gets mail or ends states what lands in its context per run and how long that context lives. One job per fresh session beats a long-lived session that accumulates jobs: a wake-driven agent on the 5-minute cache pays a full cold rewrite on each wake. Example: `076a41905` (a fresh keeper session per card, ended at its verdict).
