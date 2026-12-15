# Explore helper: mined sequences and the Serena / RepoMapper trial (card 2494, step 1)

Run 2026-12-12 09:05-09:25 CST by Tepig on lime/local cbc728f5b. Model: claude-sonnet-5-5 (the helper model for code cards), argv as `claudeHelperArgv` read mode + stream. Raw stream-json for every run is kept in the session scratch only; the numbers below are all of it.

## Method

- **No helper transcripts exist.** The helper runs with `--no-session-persistence` and Camp keeps only usage rows in cost-ledger.jsonl (2234 helper rows, no tool calls). So I replayed the real exploration prompt (`explorationTask`, same prefix, same argv) on 10 recent done PokeCamp code cards and saved the stream: R0 task-20261211052305-4167, R1 task-20261211080627-loxuue, R2 task-20261211170730-4830, R3 task-20261211213344-4940, R4 task-20261207144828-2238, R5 task-20261208100212-2401, R6 task-20261209123755-2932, R7 task-20261212044203-5270, R8 task-20261208231718-2485, R9 task-20261207043653-2181.
- 10 exploration questions with grep-verified answers: M1-M5 on munder-difflin, G1-G7 on GravityTactics (G6, G7 are in `Core/`, which has csproj files; G1-G5 are in `Assets/_Project`, which has none). Accuracy = share of the expected files/names the answer contains.
- Arms: baseline (argv as shipped, `--safe-mode`); no-safe-mode baseline (MCP needs safe-mode off, see Traps); Serena unsteered; Serena steered (one prompt line: prefer the serena symbol tools); RepoMapper outline prepended to the prompt; harness git history prepended to the prompt.

## 1. Top 15 call sequences (helper's own runs, 10 real cards, 88 calls)

Singles: Grep 46, Read with a line range 22, Read whole file 9, Bash 8 (all refused), Glob 3. Mean **8.8 calls per card**, $0.081 per card.

| # | Pair | Count |
|---|---|---|
| 1 | `Grep>Grep` | 19 |
| 2 | `Read(range)>Grep` | 11 |
| 3 | `Grep>Read(range)` | 10 |
| 4 | `Grep>Bash` | 8 |
| 5 | `Read(range)>Read(range)` | 7 |
| 6 | `Read>Grep` | 4 |
| 7 | `Bash>Grep` | 3 |
| 8 | `Read>Read(range)` | 3 |
| 9 | `Grep>Read` | 2 |
| 10 | `Bash>Read(range)` | 2 |
| 11 | `Grep>Glob` | 2 |
| 12 | `Read>Read` | 2 |
| 13 | `Bash>Read` | 2 |
| 14 | `Glob>Read` | 1 |
| 15 | `Read(range)>Read` | 1 |

| # | Triple | Count |
|---|---|---|
| 1 | `Grep>Grep>Read(range)` | 7 |
| 2 | `Grep>Read(range)>Grep` | 6 |
| 3 | `Grep>Grep>Grep` | 6 |
| 4 | `Read(range)>Read(range)>Grep` | 4 |
| 5 | `Grep>Bash>Grep` | 3 |
| 6 | `Bash>Grep>Grep` | 3 |
| 7 | `Grep>Read(range)>Read(range)` | 3 |
| 8 | `Read(range)>Grep>Grep` | 3 |
| 9 | `Read>Grep>Grep` | 3 |
| 10 | `Grep>Bash>Read(range)` | 2 |
| 11 | `Bash>Read(range)>Read(range)` | 2 |
| 12 | `Read(range)>Read(range)>Read(range)` | 2 |
| 13 | `Read(range)>Grep>Read(range)` | 2 |
| 14 | `Read>Read>Grep` | 2 |
| 15 | `Grep>Bash>Read` | 2 |

**Finding:** 8 of 88 calls (9%, in 8 of 10 runs) are `git log` / `git branch` through Bash, which read mode denies (`No such tool available: Bash`). The prompt asks for "git log of the files involved" and no tool provides it. Each refusal is a wasted turn; the history is then missing from the findings.

## 2. Serena (oraios/serena 2.1.1.dev0, git main)

| Arm | Questions: calls/q | Accuracy | Real cards: calls/card | $ per card |
|---|---|---|---|---|
| no-safe-mode baseline, munder-difflin | 2.2 | 5/5 | 9.7 | 0.116 |
| Serena unsteered (TS server not yet installed) | 2.0 | 5/5 | 8.7 | 0.110 |
| Serena steered, TS server working | 2.4 | 5/5 | 9.6 | 0.114 |
| no-safe-mode baseline, GravityTactics G1-G7 | 1.0 | 7/7 | - | - |
| Serena steered, C# (OmniSharp, Core only) | 2.0 | 7/7 | - | - |

- Unsteered, the helper never called a Serena tool (0 of 97 calls) although the tools were in its list.
- Steered, it used Serena on narrow symbol questions (M1-M3, every G question) but **never on the 10 real cards** (0 of 96 calls), and real-card calls stayed flat (9.6 vs 9.7).
- C#: every steered G answer was `find_symbol` then a Grep fallback, 2 calls where Grep alone took 1. `Assets/_Project` classes are not indexed at all: Unity generates no csproj/sln in a batch-only checkout, so only `Core/*.csproj` is seen, and only after I wrote a scratch `.sln` (OmniSharp refuses without one). First `find_symbol` on Core took 23 s (indexing).
- Accuracy was already 100% without Serena. Serena did not raise it on any question.

**Cost to run it in Camp (all hit during the trial):**
- `--safe-mode` disables every MCP server, including ones passed by `--mcp-config`. Adopting any MCP tool means dropping `--safe-mode` from the helper argv (and so loading CLAUDE.md and user settings into each helper). `--bare` keeps MCP but needs an API key (OAuth is never read), so it does not work on this machine.
- Default agent interface in this version is `serena_repl` (Python execution with shell and edit facades), not read-only. It needs `--agent-interface tools --mode planning` plus `read_only: true` in `.serena/project.yml`.
- Writes `.serena/` into the project root; auto-detect wrote `language_servers: []` for munder-difflin (had to set it by hand).
- Downloads at first start, per language server: registry.npmjs.org (TS); the default C# server needs the .NET 10 runtime (host has 8.0.30), so I used OmniSharp, which needs roslynomnisharp.blob.core.windows.net and download.visualstudio.microsoft.com. pypi.org and files.pythonhosted.org for the install. It also phones home usage to oraios-software.de (refused by the jail proxy, logged as a warning).
- Hooks that steer agents off Grep cannot run: the helper sets `disableAllHooks`.

**Verdict: do not adopt Serena for the helper.** It adds calls and setup, and gives no accuracy gain on these questions.

## 3. RepoMapper (pdavis68/RepoMapper, main) as the outline part of the start packet

- Packet size: 1024-token budget gives ~4.1 KB per card (4086-4199 chars); 2048 gives ~8.4 KB.
- Ranking: on munder-difflin every file ranks 1.0 except files the card names (10.0). No reference graph forms for TS, so the outline is the card's named files plus filler from unrelated files (R0's map led with fleetInputs.ts, codexPollGuard.ts, pricing.ts for a finish_card card). `.cjs` tests never appear.
- Did the helper skip orientation reads? No. With the outline prepended, calls went **88 -> 107** (+22%) and cost $0.81 -> $1.05 over the same 10 cards; 7 of 10 cards took more calls.
- Setup: needs Python 3.13 by its lockfile (host has 3.12); unpinned requirements pull an incompatible tree-sitter pack; tiktoken downloads its encoding from openaipublic.blob.core.windows.net (I shimmed token counting as chars/4).

**Verdict: do not adopt.** This is a proxy for worker behaviour: I measured the exploration helper, not live workers.

## 4. The gap the mined sequences point at: git history

Arm: same 10 cards, the prompt says the git history is below, and the harness appends `git log --oneline -8 --all -i --grep=<card id suffix>` plus `git log --oneline -5 -- <files the card names>` (412-1240 chars).

| | calls | $ | Bash refusals | file:line citations |
|---|---|---|---|---|
| baseline (shipped argv) | 88 | 0.81 | 8 | 56 |
| + git history | **56** | 0.63 | 0 | 29 |

Calls drop 36% and cost 22%, with no refused calls. **Caveat:** citations halved. The cheaper answers may also be shallower: citation count is not accuracy, and this needs a quality check in the tests step before it counts as a win.

Remaining mined sequences: `Grep>Grep` (19) is mostly widening a search, which Grep's regex alternation already covers. `Grep>Read(range)` (10) and `Read(range)>Grep` (11) are the find_and_read candidate. Each saves at most one turn per use, and a Camp MCP tool for it would meet the same `--safe-mode` blocker as Serena.

## Recommendation for steps 2-3

1. Adopt neither Serena nor RepoMapper.
2. Build the one gap: Camp computes the card's git history (commits naming the card id, recent commits on files the card names) and puts it in the exploration prompt, replacing "git log of the files involved". This is prompt text, not an MCP tool, so `--safe-mode` stays.
3. Add a tool-call counter to `helperStreamOf` (count `tool_use` blocks) and write `calls` on the helper ledger row, so "helper calls per task" is measured in production, not replayed.
4. Skip find_and_read for now. Revisit only if the production counter shows `Grep>Read(range)` still dominates after (2).

Before (replayed, shipped argv): **8.8 calls per card**. After: to be measured by (3) once (2) ships. The replay estimate is 5.6.
