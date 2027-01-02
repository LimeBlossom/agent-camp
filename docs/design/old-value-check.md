# Old value search (camp-old-value-check)

After a rename, a move or a removal, a script finds where the old value is still in use. It reads only and makes no model call.
Nothing in Camp waits on its answer. It never says that nothing is left: it says what it found in the places it read.
Holding a done on leftovers is a card of its own (camp-old-value-hold-at-done); the code and the measurements of a first
version are at commit 492c687f0, and e8273d774 adds one hit per folder in a commit.

## Command: `hive-old-value <value>...`

A shim beside `hive-rename-agent`, run under ELECTRON_RUN_AS_NODE. It prints `path:line: text` by place, at most 5 lines per file. With no hit it prints
"Nothing found in the places read. This does not prove that nothing is left." After either: "Places read", "Could not be read, or did not finish" when there is
one, the count of mentions in history, and "Not searched".

| Exit | Meaning |
|---|---|
| 0 | The search ran and found nothing in what it read |
| 1 | It found uses |
| 2 | Nothing found, and a listed place could not be read or did not finish; also wrong usage |

Folders skipped as history count as history, not as "Not searched".

## What is left out

Every filter and prune ends in one function, `leaveOut(place, path, reason)`, which records the path and answers true. What grep and find pass over on their own
(links, devices, skipped folders) is printed by the same `find` walk and goes through it too. What the reason does to the answer:

| Reason | Examples | Exit |
|---|---|---|
| gap, failed | an unreadable folder, a missing or broken place, a repository git cannot open, a place past its limit | 2 when nothing is found |
| gap | a checkout, a link to a place nobody reads, a file git does not track or a submodule, a file in Camp's home or data folder that no place reads | listed as not searched, no change |
| history | `.holding`, transcripts, an agent's notes | no change |
| elsewhere | a link whose target another place reads, or lists itself | no change |
| fixed | the list below, in the one row "Never read" with a count | no change |

Why each fixed name is safe:

- **`.git` folders.** Commits, refs and the index are history; the files they hold are read in the working tree. Their `config` and `hooks` are not read, and could
  hold a path: that is a known limit.
- **`node_modules`.** Installed from the lock file and overwritten by the next install. The package file and the lock file are read.
- **`Library` beside `Assets`.** Unity's import cache, rebuilt from Assets and Packages. A `Library` anywhere else is a gap.
- **Sockets, pipes and devices.** They hold no text. Their names are read.
- **Binary files.** grep passes over them, so they are named without a count. Most are built from text that is read. The databases have a place of their own.

A command that is stopped had counted only what it had met by then; the place has its "stopped after" row.

### Not covered

Known, and accepted. None of these is named by a row of its own:

- A second worktree of one repository that an agent works in outside scratch. The repo place reads the first worktree it meets, so the other's branch and own
  files are neither read nor listed. On 2026-12-29 no agent in `registry.json` worked in one.
- `config` and `hooks` in a `.git` folder.
- A `.git` folder with none of `HEAD`, `objects` and `refs` (there is one in the home folder of this machine) is no repository, to git and to the search.
- The first `git rev-parse` in each repository has no time limit of its own; only the searches after it count against the limit.
- Binary files: the "Never read" row says so, without a count.
- Database columns that are not text, virtual tables, and palace tables other than `embedding_metadata`.

## The search (`oldValueSweep.ts`)

`LIVE_PLACES` is the one list of places. Two callers run the same steps over it:

- `sweepOldValues`, after an agent rename: synchronous, counts, takes the rename's match rule.
- `searchOldValues`, for the command: with lines, places side by side, 50 s for each place. A place that runs out is listed as not finished. What its stopped
  command had found by then is still reported, so a use that was seen is exit 1 and never lost to the limit.

Rules of the places:

- **One real folder, one place.** The hive, `~/.claude` and the vault are git repositories too. The repo place leaves them out by their real path, so each is read
  once, under its own history rules.
- **Repositories.** Text, names and link targets of tracked files. A folder that carries the value is one row, however many files are in it.
- **Vault.** Notes are live, daily logs are history.
- **Agent folders.** For the command: the folder, what is directly in it and in its `.codex`. Deeper is notes and mail, and the place is listed as not counted.
- **Fixed files** (roster, config, tunnels, the databases). The file may itself be a link. Names directly in Camp's home and data folder are read; a backup's name
  there is history. A link that leads nowhere is read by name and target at any depth the search looks into.
- **Scratch.** `.holding` is never opened. `camp-tool-output` is history; the command reads it after everything live, so it cannot stop the live search.
  Git checkouts two levels down are not opened. The folder name and link of each are read. Every one is listed as not searched, one row for each folder that
  holds them and each reason:
  - Of a repository the repo place reads: its own work is not searched (another branch, uncommitted and untracked files).
  - Of any other repository: nothing of it is searched. On 2026-12-29 there were 499 of these; grep over them did not end in 150 s.

  They do not change the exit code. Reading them was not chosen: a checkout on an
  old branch holds every name that was renamed since, and each would be a row.
- **Links.** A link below a place is not opened, apart from a link to a file that grep is given by name. Its own name and target are read. When the target is in a
  place, it is read there; otherwise the link is listed as not searched. A link into an agent's folder counts as read only from that place, or when it leads
  to a config file that is read as live; any other is listed as not searched, because the notes and deeper files there are not read. A place that is itself a link is opened.
- **Folders an agent works in** that are in no repository are listed as not searched, unless a place reads them. One that is gone holds nothing.
  A folder with a `.git` at or above it (a file, or a folder with `HEAD`, `objects` or `refs`), on its own file system, that git cannot open (broken, or owned by someone else), or where git answers with a repository further up than
  that `.git`, is a repository that could not be read: it is listed with git's reason, exit 2, also when another place reads its files. The same holds for Camp's own repository.
  When `registry.json` is there and does not parse, those folders are unknown, and the file is listed as one that could not be read (exit 2).

## Every place, every form

`test/old-value-table.test.cjs` plants the value in every place as file text, file name, folder name, link target and database row, for both callers. A plant ends as
found, history or not searched; one that ends as nothing fails. A new place, root, repository or skipped folder without a row in the table fails too.

`test/old-value-command.test.cjs` has a second table, `LEFT_OUT`: one floor for each way a path can be left out. Each floor answers exit 0 before the plant, and
must then give a hit, a "Not searched" row, a "Could not be read, or did not finish" row or one more in "Never read".

## The first real rename search (2026-12-29)

The search for `piplup-muejsgu8`, over the same live places:

| | Rows | Of them in scratch | Time |
|---|---|---|---|
| Build 19151a0d9 | 235, 2 of them real by the Boss's reading | 54 | about 3.5 h |
| This branch, before unread checkouts were listed | 8 | 7 | 19 min with the scratch root, 129 s for everything else |

The 7 scratch rows are copies agents made by hand. No rule tells such a copy from a live file. The database places were not read in the second count.

## Token cost

Net lower than before this card. Sizes in characters.

| Part | Before this card | After | Who pays, how often |
|---|---|---|---|
| Mail after a rename, nothing found and every place read | one mail of about 230, and the Boss turn that reads it | no mail, no turn | the Boss, once for each rename |
| Mail after a rename, nothing found and a place failed | about 230 plus one "Not searched" row of about 110 for each path | about 250: one line names the failed places | the Boss, once for each rename |
| Mail after a rename with uses or a waiting store | the lists, plus the "Not searched" rows | the lists, plus that one line when a place failed | the Boss, once for each rename |
| PROTOCOL.md | 0 | 141, one line that points to `--help` | an agent that opens that file |
| `hive-old-value --help` | none | about 460 | only the agent that runs it |

The mail no longer carries "Places read", the history count or the "Not searched" rows: they are in `agent-renames.json`, whose path the mail gives.
A result with nothing to act on is mailed only when an earlier result of the same rename was mailed, so a waiting store the Boss was told of is closed.
No session start, wake, nudge or tool-description text is added.
