# Renaming an agent moves its id, folders and records

Card camp-rename-agent-moves-everything. First use: `piplup-muejsgu8` becomes `prinplup-muejsgu8`. Lines are at 309fe652c.
Counts are from the live hive on 2026-12-29, read-only.

## Decisions
1. **It runs in the shell process at start,** right after the single-instance lock (`mainShell.ts:47`), before the window, `harness.db`
   and the hive host. In-process mode calls it at the same point, after the lock in `mainSlack.ts:722`. Nothing has read a store yet.
2. **A rename only queues.** A request is one file per agent, `hive/agent-rename-queue/<id>.json`. A run has its own file,
   `hive/agent-rename-journal/<first id>.json`. A request never changes a journal, so asking again cannot lose unfinished work.
   **An agent has at most one journal file.** `<first id>` is the old id of its first rename not yet reported. A later rename finds the open
   journal by its new id and writes over that same file, whatever the ids are by then. So no second file exists that a stop could leave behind.
3. **It goes forward or it goes back.** The new id exists nowhere before the move, so undo is the same steps with the ids swapped.
   Every step can be run again.
4. **One permanent record maps old to new:** `hive/agent-renames.json`, read through one helper, `currentAgentId(id)`. History files are never edited.
5. **Live stores are walked, not listed field by field.** An unknown JSON file that holds the id shows up in the sweep as missed.

## What is replaced in a file
- A JSON key or whole value equal to the old id, and a compound the code builds (`pty-<id>`).
- The id as a folder in a path: `/<id>/` anywhere, or `/<id>` at the end of a value that is only a path. Path spelling (symlink or real) is kept.
- Any other mention in prose stays. A longer id that starts with the old one is never touched.

## Stores (state | path | test)
"Must" means a failure undoes the whole rename. "Side" means it is kept in the journal, retried at the next start, and never blocks Camp.

| # | State | Path | Change | Kind | Test |
|---|---|---|---|---|---|
| 1 | Agent folder, 8.1 GB, 37,465 files | `hive/agents/<id>` | folder rename | must | same inode after; other Piplup byte-identical |
| 2 | Scratch, 70 MB | `~/.hive-scratch/<id>` (`/media/.../.hive-scratch` is a symlink to it) | one folder rename | must | both spellings resolve; moved once |
| 3 | Jail network folder | `~/.hive-scratch/.jail-net/<id>` | folder rename | must | moved; absent is fine |
| 4 | Codex sessions | `~/.codex/sessions` and `archived_sessions`, `munder-difflin/<hash>/<id>` | folder rename | must | links in the agent's `.codex` resolve |
| 5 | Claude transcripts, 3 folders | `~/.claude/projects/<dashed cwd>` | rename each folder keyed by a moved cwd | must | `projectDir(new cwd)` finds the session file; nothing copied |
| 6 | Memory staging | `palace-stage/<id>` | folder rename | must | next mine sees unchanged sources |
| 7 | Links inside 1 to 4 that name the id | e.g. `.codex/sessions`, `packages/.../current` | relink | must | no dangling link that resolved before |
| 8 | Git worktrees, 2: ChillSeekers-629 and catalog-394 | `<repo>/.git/worktrees/*/gitdir` | `git worktree repair <new path>`; submodule `core.worktree` by path rule | must | `git status` clean, branch and HEAD unchanged, not prunable |
| 9 | Registry | `hive/registry.json` | key, id, name | must | new key only |
| 10 | Roster | `roster.json` agents, archived, restorable (id, ptyId), queues, selectedId | walk; name; character when asked | must | row equal except id, ptyId, name, character |
| 11 | Config | userData `config.json` (`sandboxedAgents` today, any other id list) | walk | must | jail list holds the new id |
| 12 | Cards | `hive/tasks.json` | assignee and other exact fields, paths; prose stays | must | done cards owned by the new id; prose unchanged |
| 13 | Other live hive JSON | `stuck-escalation`, `restart-resume`, `held-dones`, `gate-holds` and the rest of `hive/*.json` | walk | must | seeded unknown file is walked too |
| 14 | Agent's own config | `settings.json`, `mcp.json`, `cursor.json`, `.codex/config.toml` | path rule | must | no old path left |
| 15 | Agent's own text | `identity.md` (rebuilt with `identityText`), first heading and paths of `memory.md` and `memory-archive.md` | rewrite | must | new name, id and folder; body prose unchanged |
| 16 | Codex thread index | `.codex/state_5.sqlite` `threads.rollout_path`, 10 rows | one transaction, path rule | side | thread resumes by its path |
| 17 | Folder trust | `~/.claude.json` `projects` keys, 4 | rename keys; write only if the file has not changed since it was read | side | trust kept; other keys byte-equal; contents never logged |
| 18 | Prompt history | `harness.db` `command_history.agent_id`, 6 rows | one transaction | side | history lists under the new id |
| 19 | Shared memory | `palace/chroma.sqlite3` metadata `wing` and `source_file`, 282 rows each | one transaction | side | `--wing <new>` finds the notes; re-mine adds no duplicate |
| 20 | Memory links | `hallways.sqlite3` `wing`, `record`, 75 rows; `tunnels.json` wings, 61 | one transaction; walk | side | rows under the new wing, other wings equal |
| 21 | Fleet | `hive/fleet.json` | walk; Camp rebuilds it | side | new id |
| 22 | Other userData JSON | `agent-sdk-cost-totals` and similar | walk | side | seeded file |

The renderer's localStorage copy needs no step: a filled `roster.json` always wins over it (`rosterSource.ts`).

**History, never edited:** `log.jsonl`, `cost-ledger.jsonl`, `engine-ledger.jsonl`, `friction.jsonl`, `tasks-archive.jsonl`, `board.md`, `backups/`,
`roster-backups/`, `palace-rotations/`, `crashes/`, `card-attachments/`, `vault-inbox/.done/`, `spawn-requests/.done/`, `*.bak*`, `*.before-*`, `*backup`,
`renderer.log`, session transcripts and Codex rollouts, memory text in the palace, other agents' notes, git branches and commits.

**Readers that go through `currentAgentId`:** `costLifetime.foldLine`, `usageLedger.costRecord` and its engine twin, `bugOriginReport.foldSpend`,
per-agent reads of `log.jsonl`, card owner in `settleHandoff`, and the mail recipient in `hiveRouting.resolveTo`. Spend must map the id
**before** it builds the `agent + session` key: ledger rows are running totals, so a session resumed after the rename would count twice.
Old text that cites `agents/<old>/...` opens through `currentAgentPath(path)`. A guard test fails when a reader of a ledger's `agent_id` skips the helper.

## Order at start

| # | Step | Why here | What makes it void |
|---|---|---|---|
| 1 | List journals and requests; none: return after two failed folder reads. Journals finish first, then requests | normal starts pay nothing | - |
| 2 | Checks (below) and the full plan, no writes | a refusal must cost nothing | a store changing; nothing else runs yet |
| 3 | Write the journal: `applying`, with the plan. If the agent has an open journal, write over that file and carry its unreported sweep ids and its previous contents | every later stop is recoverable; one rename over one file, so there is no moment with two journals | - |
| 4 | Folder renames, 1 to 6 | most likely to fail, cheapest to undo | a crash: next start continues |
| 5 | Links and worktrees, 7 and 8 | need the new folders | same |
| 6 | Must records, 9 to 15, registry last | the registry is what makes the new id real | same |
| 7 | Move `agent-identities.json`, add the old id to `agent-renames.json`, then journal `moved` with `sweep: due` | the id is mapped only once the new one is live | same |
| 8 | Side stores, 16 to 22 | cannot undo the rename | a locked database: stays queued |
| 9 | Camp starts. The sweep runs later in a child process and reports to the Boss | reading takes about 20 s and must not hold the start | - |

Each file is written to a temp file beside it and renamed over. Each folder step reads the disk: old only, rename; new only, already done;
both, stop and undo; neither, skip if the plan said it was absent.

## Stopping halfway

| Stopped | Next start |
|---|---|
| Before the journal | Queue is intact, starts from step 2 |
| During 4, 5 or 6 | Reruns from step 4; finished steps are no-ops |
| A must step fails (disk full, both folders exist) | Runs the same steps with the ids swapped, drops the request, tells the Boss why |
| Undo fails too | Journal stays `undoing`, retried next start; the agent is held from spawning so no empty folder is made under either id; Boss told |
| Between 6 and 7 | Reruns; the record is added once |
| During 8 | Only unfinished side stores run again; the sweep lists them as pending |

Test: a stop is injected after every single step, forward and undo, and the next start must end fully new or fully old.

## Checks before the move
Refuse, name the reason, and change nothing when:
- the agent has a living process in `agent-sessions.json` (pid and start time both match) or one with its `AGENT_ID`;
- its roster queue, `spawn-requests/` or `wake-requests/` holds work for it;
- a card it holds that is not done has merge state (`review`, `mergeWait`, `limeApproval`, `reviewPassed`, `branchHeldWait`);
- the new id is in the registry, roster, `agent-renames.json` for another agent, or any target folder exists;
- another registry id starts with `<old id>-` (its transcript folders could not be told apart);
- a source and its target are on different drives.

- the agent is archived or no longer in the registry.

A living session or queued work keeps the request for the next start. The other refusals drop it. Both tell the Boss once.

**An unfinished earlier rename.** Journals finish before any request runs. While a side store of A to B is pending, or an undo is stuck, a request for that
agent waits, and naming back deletes only the request. Archive and remove are refused while a journal is applying or undoing.

**Old scratch citations.** Prose keeps the old path, so the cleanup must know it: `vaultCitedScratchPaths` and `openCardsReferencing` read the rename
record and protect the new path. Cleanup skips both ids of a journal that is applying or undoing.

## Who asks for it
- **Edit Agent:** when the new name gives a new id, nothing changes yet. Name, character and id change together at the restart, and the modal says
  "Renames at next restart". A dropped request therefore leaves the agent fully old, never a new name on an old id.
  The id is the hire's own rule (`mainIpc.ts:176`): name slug plus the agent's existing suffix. Cancel deletes the waiting request, and so does naming it back;
  a second name replaces it and keeps the waiting character unless another one is picked. The modal shows the waiting name and character only when a rename
  is queued or saving would queue one. When the id stays the same (`god`, `pichu`, same slug) the name changes at once, as today.
- **Boss:** `hive-rename-agent <id> <name> [--character c] [--dry-run]`, a bin script over the same planner, bundled like `mergeEvalChild`.
  `--dry-run` prints checks, every move with its size, rows per store, and idle scratch with sizes. It writes nothing.
  This one is needed for the first use: the name is already Prinplup, so only the id and character change.
- Going back to an earlier name is allowed when that id maps to this same agent; its old record is then removed.

## Final sweep
One module, `src/main/oldValueSweep.ts`, owns the search and the one list of live places, `LIVE_PLACES`: repo, hive files, roster, config, agent
folders, scratch, `~/.claude`, `~/.codex`, theme packs (userData `themes/`), palace and databases. Each place says where it is, how it is read and which
parts are history. It takes any set of old values plus a match rule and knows nothing about agents; the rename passes the id with its id rule.
`hive-old-value` runs the same search for other changes. Entries marked as moved are the only source of the rename's planner. The repo
(Camp's own and the one of every registered agent's folder, tracked files) and theme packs are search-only: reported, never changed.

For a rename it searches for the old id and prints each place as **history** (matches a rule in the list), **pending** (side store not done) or **missed**
(everything else). Text inside a live file that the prose rule left alone is history. The result is stored on the rename's record, with the places read.
The Boss is mailed once when it holds a use, a waiting store or a place that failed, or when it closes a result that was mailed. A result with nothing to act on sends no mail.

The journal holds `sweep: due` from the write that marks the move done, and is deleted only after the result and the mail are written and no side store is
pending. A quit during the sweep means the next start runs it again. The mail's file name is fixed by ids and result, so a rerun sends no second copy.

**A later rename of the same agent before the sweep reported.** Requests run before the sweep, so the new journal is written over the old one, in the same file, and takes over its
unreported old ids. The sweep then searches for every id left behind and never for the current one: A to B to C searches A and B, A to B to A only B.
If the second rename is undone, the first journal's contents, carried inside the second, are written back over the same file with the sweep still due.

## No hand edits of an identity
Built last, once the rename works. The agent guard refuses an edit that changes an agent's name, id or character in `registry.json`, `roster.json`,
`fleet.json` or `config.json`. It applies to every agent, the Boss included, and `HIVE_GUARD_OVERRIDE` does not lift it. The refusal gives the
`hive-rename-agent` command. `--character` alone is a valid rename, so nothing legitimate is left without a way.

- **Write, Edit, MultiEdit, patch:** build the resulting JSON and compare identities with the file on disk. Refused: the same id with another name or
  character, or one id gone while an unknown one appears. Adding or removing a row, and every other field, passes. For `config.json` only an id
  swapped for one the registry does not know is refused. A result that does not parse is refused, since it cannot be compared.
- **Shell:** refused when the line can write one of the four files (the `memoryGuard.ts` reading of redirects, `sed -i`, `tee`, interpreters) and sets an
  identity field, or replaces a known id, name or character with another value. Naming an id or a field is no reason: `jq` adding a known id to
  `sandboxedAgents` passes, and so does `select(.id == "x")` to set another field. What the guard cannot tell, the backstop catches.
- **Backstop:** a script file can hide its write from the guard. Camp keeps the identities it last wrote; when a file changes on disk
  without a rename in the journal, it puts back only the changed identity fields and tells the Boss once. Camp's own writes and hires update that copy (`hive/agent-identities.json`).
  A rename moves it as a must step right after the registry, so a pending side store cannot make the backstop undo a rename that stands.

## As built
- **Asking is its own module,** `agentRenameRequest.ts`, with no database import, so the running Camp and the script share it. `agentRename.ts` runs the queue.
- **The sweep child** is `agentRenameCli.js --sweep`, started by `applyQueuedRenames` right after the renames and only when a journal says a sweep is due.
- **Cancel is its own call** (`hiveCancelRename`, `hive-rename-agent <id> --cancel`). An agent whose id does not match its name asks for a new id with
  its own name, so that name takes back only a waiting rename to another one.
- **A handed-off card blocks too.** The open-merge check asks whose work the card is (`replayAuthor`), not only who is assigned.
- **A folder Camp may not enter** moves with its parent. Its links stay as they were; the sweep mail names its place as not read and the record names the folder.
- **A former id is held too.** `renameHold` also refuses to start, hire or archive under an id that was renamed away, and names the agent it is now.
- **`identity.md`** changes only in its heading, id and folder lines, so an outside note in it stays.
- **`agent-identities.json`** keeps a `next` value beside the last one: Camp's writers note a change before they write it, so a stop between the two is not put back.
- **A waiting rename shows** in Edit Agent ("Renames at next restart", with a cancel) and in the inline name editor as "Old → New".
- **`hive-rename-agent` has no Windows shim.** Edit Agent works there.
- **Trial on 2026-12-29,** on a trimmed copy of the live hive: `piplup-muejsgu8` to `prinplup-muejsgu8` took under 1 s, sweep 0 missed, `piplup-mxkzyogl` unchanged.

## Limits
- Links from outside the moved folders into them are reported, not changed.
- Unity `Library` caches may hold the old path; Unity rebuilds them.
- The rename applies to the hive open at start. A hive picked later applies its own queue at its next start.
- All tests and the trial run use a copied, trimmed hive with its own home folder. The live run is the Boss's.

## Token cost
Adds one Boss mail per rename only when the sweep has something to act on (a use, a waiting store, a place that failed), a second only when a pending store changes the result, and one per undone hand edit. A refusal is a tool result, only on the bad edit. No new prompt, tool description, wake or nudge. Net: same.

## State, path, test
The table Camp's design review reads. Each Test cell is one test title.

| State | Path | Test |
|---|---|---|
| agent folder hive/agents/<id> | Folder rename on the same drive; undo renames it back | `rename moves the agent folder by inode and leaves the other Piplup byte-identical` |
| scratch folder ~/.hive-scratch/<id>, two spellings | One rename after realpath; a record keeps the spelling it had | `rename moves scratch once and both spellings resolve` |
| jail folder .hive-scratch/.jail-net/<id> | Folder rename; absent is fine | `rename moves the jail folder and accepts a missing one` |
| Codex sessions and archived_sessions folders, links in the agent folder | Folder rename, then relink | `rename leaves no Codex link dangling that resolved before` |
| Claude transcript folders keyed by a moved cwd | Rename each one, both cwd spellings; never copied | `rename lets a session resume from its transcript under the new cwd` |
| palace-stage/<id> | Folder rename | `rename keeps memory staging sources unchanged for the next mine` |
| git worktrees and submodule core.worktree | git worktree repair after the move and after an undo; branch names stay | `rename repairs worktrees with the same branch and HEAD` |
| registry.json | Walk plus name; last of the must stores | `rename leaves only the new id in the registry` |
| roster.json rows, queues, selectedId | Walk plus name and character, before Camp loads it | `rename changes only id, ptyId, name and character in the roster row` |
| config.json id lists | Walk | `rename puts the new id in the jail list` |
| tasks.json | Exact fields and paths change; prose stays | `rename moves card ownership and leaves card prose unchanged` |
| other hive JSON, known or unknown | Generic walk, no list of files | `rename walks a hive JSON file it has never heard of` |
| agent settings.json, mcp.json, cursor.json, Codex config, identity.md, memory headings | Path rule; identity.md rebuilt | `rename leaves no old path in the agent config and keeps memory prose` |
| Codex state_5.sqlite rollout_path | Side store: one transaction, retried at the next start | `rename updates Codex thread paths` |
| ~/.claude.json folder trust | Side store: written only if unchanged since it was read; contents never logged | `rename keeps folder trust and every other Claude key` |
| harness.db command_history | Side store: one transaction before Camp opens it | `rename keeps prompt history under the new id` |
| palace wing and source_file, hallways, tunnels | Side store: one transaction each | `rename lets memory search find old notes under the new wing` |
| fleet.json and other userData JSON | Side store: walk | `rename walks fleet and userData JSON` |
| rename request hive/agent-rename-queue/<id>.json: set, replace, cancel | One file per agent, so writers cannot lose each other. A second name replaces it; naming back deletes it. A request never touches a journal | `rename request can be set, replaced and cancelled before the restart` |
| Edit Agent rename that changes the id | Nothing changes now: name, character and id change together at the restart. The modal says the rename waits for a restart | `Edit Agent rename keeps the old name until the id moves` |
| Edit Agent rename, request dropped at start | Refused for good, or undone: the agent is fully old (name, character, id); Boss told once; it can be asked again | `a dropped rename leaves the old name and the old id` |
| Edit Agent rename that keeps the id (god, pichu, or the same slug) | Name changes at once; nothing to move, no request written | `a rename that keeps the id changes the name at once` |
| request consumed | Journal is written first with the request id, then the request is deleted; a stop between the two deletes it at the next start and does not run it twice | `a request already in the journal is not run twice` |
| request file or journal that does not parse | No rename runs, the file stays, Boss told once; Camp starts. Held: the id in the file name and the id it maps to now. The identity backstop does nothing until the file is readable | `an unreadable rename file stops renames and not Camp` |
| journal hive/agent-rename-journal/<first id>.json, phase applying | Next start reruns idempotent steps from the journal before any request | `a stop after any step ends fully new or fully old` |
| journal, a must step fails | Same steps with the ids swapped; journal removed once every store is back (or the first rename's due contents written back over the same file, see the sweep rows); Boss told once | `a failed must step undoes every store to its starting bytes` |
| journal, phase undoing | Stays until the undo finishes; agent held from spawning; retried each start | `a stuck undo holds the agent and is retried` |
| journal undoing, user names the agent back or to C | Naming back deletes only a waiting request; a new request waits. Journal and spawn hold stay until the undo is done, then the request runs | `naming back during a stuck undo keeps the journal and the hold` |
| journal moved, side store still pending (A to B) | Rename stands; only the unfinished side stores rerun at each start | `a locked side store is retried until it is done` |
| journal moved with a pending side store, then B to C or B to A asked | The request waits. A start finishes the A to B side stores first; the request runs only when none is pending, otherwise it stays for the next start | `a second rename waits for the first one to finish its side stores` |
| another agent asks while a journal is open | Runs when no journal is applying or undoing; a pending side store of another agent does not block it | `a pending side store of one agent does not block another rename` |
| archive or remove an agent whose journal is applying or undoing | Refused with the reason until the undo is done; allowed when only side stores are pending, which then finish on what exists | `an agent with a stuck undo cannot be archived or removed` |
| request whose agent was removed before the start | Not in the registry: request deleted, no store written, Boss told once | `a queued rename of a removed agent changes nothing` |
| request whose agent was archived before the start | Request deleted, no store written, Boss told once. Asking for an archived agent is refused; restore it first | `a queued rename of an archived agent changes nothing` |
| refusal: living session or queued work | Request kept for the next start, nothing changed, Boss told once (told flag in the request) | `a busy agent keeps its rename request and is reported once` |
| refusal: open merge, new id or target exists, id prefix clash, other drive | Request deleted, nothing changed, Boss told once | `a rename that can never run is dropped with nothing changed` |
| agent-renames.json, old to new | Added in the step after the registry; chains A to B to C; going back removes the entry; not added on undo | `the rename record follows a chain, a way back and an undo` |
| agent-renames.json, new hire | A hire never gets an id that is an old id in the record | `a hire cannot take the old id of a renamed agent` |
| history: logs, ledgers, archived cards, old mail | Never edited. Readers map the id before they key spend by session | `spend totals and old mail resolve to the renamed agent` |
| readers of a ledger agent_id | All go through currentAgentId | `every ledger reader maps the agent id` |
| scratchReclaim, vault notes that cite .hive-scratch/<old id>/... | vaultCitedScratchPaths maps the first folder through the record, so the new path is protected; a bare old agent folder is still skipped | `reclaim keeps a renamed file the vault cites by its old path` |
| scratchReclaim, leftovers and approved merge, open cards that cite the old path in prose | openCardsReferencing also looks for every former spelling of the folder, so all three callers get it | `reclaim keeps a renamed file an open card cites by its old path` |
| scratchReclaim while a journal is applying or undoing | Skips both ids of that journal | `reclaim skips an agent whose rename is unfinished` |
| start order, host and in-process mode | After the instance lock, before roster, harness.db and hive host; a second Camp never runs it | `rename runs before any store loads in both start modes` |
| hive-rename-agent --dry-run | Prints checks, moves with sizes and rows, idle scratch | `a dry run writes nothing` |
| sweep state in the journal: due | Set in the same write as phase moved. The journal is deleted only when the sweep result is on the record, the Boss mail, when one is due, is written and no side store is pending | `the journal outlives the rename until its sweep is reported` |
| sweep due, Camp quits before the child ends | Next start runs it again from the beginning; it only reads | `a sweep cut short by a quit runs again and reports the missed file` |
| sweep due with no side store pending, then B to C or B to A runs before it was reported | The open journal is found by its new id (B) and the new one is written over that same file, A.json, in one rename; no B.json is made. It takes over the unreported old ids. One sweep, after the new rename, covers them all: A to B to C searches for A and B | `a second rename takes over the unreported sweep of the first` |
| second rename, Camp stops right after its journal is written, before anything else | One journal file for the agent, holding the second rename; the first sweep no longer exists by itself. Next start finishes the second rename and sweeps once, for B only when going back to A; no false mail | `a stop right after the second journal is written leaves one journal and no stale sweep` |
| sweep ids after a rename back (A to B to A) | An id that is the agent's current id is never searched: the list is the taken-over ids plus the old id, minus the new one, so only B. No A to B sweep is left to run | `renaming back before the sweep reports searches only the id left behind` |
| undo of a second rename that took over a due sweep | The second journal holds the first one's contents on disk from its first write, so a restart before the undo loses nothing. The undo ends by writing the first rename's contents (moved, sweep due for A) back over the same file, not by deleting it | `an undone second rename leaves the first sweep due` |
| sweep result from an older journal | A child's result carries its journal's ids; it is stored and mailed only when they equal the open journal's, otherwise ignored | `a sweep result for a replaced journal is ignored` |
| sweep mail | File name fixed by old id, new id and result hash; skipped when it is in the inbox or its .done, so a stop after the mail sends no second one. A later sweep mails only a different result | `a repeated sweep sends the same result once` |
| sweep mail, what it says | Uses and waiting stores as lists, the places that failed in one line, the path of the record. Places read, history count and the rows not searched are on the record only. No mail when nothing was found, every place was read and no earlier result was mailed | `a rename with nothing found and every place read sends no mail, and a result after a mailed one closes it` |
| sweep with a side store pending | Place listed as pending; stays due, and runs again once the store is done | `a sweep reports a pending store and runs again when it is done` |
| sweep result classes | Each place is history, pending, missed or not searched (unreadable or absent root, never silent) | `the sweep tells history, pending, missed and unsearched places apart` |
| LIVE_PLACES in oldValueSweep.ts, full list | One list: repo, hive files, roster, config, agent folders, scratch, ~/.claude, ~/.codex, theme packs, palace, databases. The test holds its own written list, so a dropped place fails | `the live place list names every required place` |
| LIVE_PLACES entry marked moves | The planner takes its stores only from these; search-only entries (repo, theme packs) never reach the planner | `the rename planner uses exactly the places marked as moved` |
| LIVE_PLACES repo | Tracked files, by git grep, in Camp's own repo and the repo of every registered agent's cwd; reported, not changed | `the sweep reports an old value left in a tracked repo file` |
| LIVE_PLACES theme packs in userData themes/ | Searched and reported, not changed | `the sweep reports an old value left in a theme pack` |
| same search for other changes | `hive-old-value` passes its own values; the module imports nothing about agents | `the old value search finds a setting name in every place` |
| identity fields in registry, roster, fleet, config: file tools | Guard compares the resulting JSON with disk. A changed name, id or character is refused for every agent and the Boss, no override; so is a result that does not parse. Refusal names hive-rename-agent | `a file tool edit of an agent identity is refused in all four files` |
| identity fields: shell writes | Refused only when a line that can write one of the four files sets an identity field (.name =, "character": in a replacement) or replaces a known id, name or character with another value (sed s, gsub, replace) | `a shell edit that changes an agent identity is refused` |
| ordinary file tool edits to the four files | Pass: other fields, adding or removing a row or a known id | `an ordinary file tool edit of the four files passes` |
| ordinary shell edits to the four files | Pass: jq adding or removing a known id in sandboxedAgents, select(.id == x) to set another field, reads. An id or field that is only named is not a reason to refuse | `an ordinary shell edit that names an agent id passes` |
| last-written identities hive/agent-identities.json, set by Camp writes and hires | Updated in the same write path; no file yet means take the current files as they are | `a hire and an Edit Agent name change are not put back` |
| last-written identities, rename that stands with a side store pending | Moved to the new id as a must step, in the write after the registry, so before phase moved and before the backstop loads; side stores play no part | `a rename with a locked palace is not put back by the backstop` |
| last-written identities, undo or unfinished journal | Undo swaps them back; the backstop skips both ids while a journal is applying or undoing | `an undone rename restores the last-written identities` |
| last-written identities, outside change the guard could not read | Backstop puts back only the identity fields, keeps other fields, Boss told once | `a hidden script edit of an agent identity is put back` |
