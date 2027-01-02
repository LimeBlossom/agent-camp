# Worktrees and gitignored Unity assets

A fresh clone or worktree of a Unity project lacks its gitignored folders (generated `Assets/_Derived`, paid asset packs). Do not copy them in by hand. List them in the Camp config instead:

```json
"unityGitignoredAssets": [
  {
    "origin": "https://github.com/example-org/example-game.git",
    "source": "/path/to/main/checkout",
    "folders": ["Assets/_Derived", "Assets/Monsters Full Pack Vol 1", "Assets/Protofactor"]
  }
]
```

- `origin` is matched against the checkout's `remote.origin.url`; add one entry per origin form (GitHub URL and local path).
- `source` is the main checkout that holds the folders.
- For each listed folder the checkout lacks, or holds only part of, the Unity broker mounts one private overlay for that run: the main checkout's copy is the read-only lower side, the checkout's own files win, and everything Unity writes there (`.meta` rewrites, bakes, deletions) goes to a layer of that run. A run on an agent's checkout never changes the main checkout. See "What a run changed" below.
- A run on the `source` checkout itself gets no overlay and writes its own art, so a rebake for everyone runs there.
- Clones sharing a `source` run at the same time, within the run and memory limits: each writes only its own overlay. A run on the `source` checkout itself waits until every clone run reading it has ended, and clone runs wait for it, because it changes files the overlays read. While a run on the `source` is queued behind clone runs, agents' new clone runs wait for it; a merge gate's run does not.
- A clone run that mounts from a `source` also waits while a Unity the broker did not start has that `source` open (an editor whose project is the `source`, or a live Unity that has `Temp/UnityLockfile` there open; a leftover lock file nobody holds does not count); the agent gets one queued notice. The check runs when the run starts: an editor opened on the `source` after that is not stopped, so close the editor before queueing runs that mount from it.
- The broker creates the mount point and removes only the mount points it created, so a folder the checkout already had is never removed.
- A listed folder the main checkout lacks refuses the run and names the folder.
- An overlay that cannot be mounted refuses the run ("refused: art overlay: ..."). It never falls back to the main checkout's copy.

## What a run changed

- An agent's run hands over the gitignored files it changed as `private-assets/` in its results folder, laid out as in the project. The run's mail names the folder and `result.json` has it as `privateAssets`. Copy back the files you want to keep; the checkout itself is not changed.
- Files the run deleted are listed in `private-assets/deleted-files.txt`, one project path per line. If they could not be listed, the result says `deletionsUnknown`.
- This covers every file inside a mounted folder, so where the checkout holds part of a listed folder, changes to its own files there come back the same way.
- A merge gate's run keeps nothing.
- If the handover fails, the files stay in the layer for 7 days and the result names it as `privateAssetsKept`. Layers of a Camp that was killed are handed over at the next start.
- A checkout that holds links to the main checkout's art (older Camps made them for the merge gate) gets the same overlays over them, listed or not.

## Folders nobody listed

Before Unity starts, the broker also **copies** each folder git ignores under `Assets/` in the main checkout that the run's checkout lacks and no mount gives it, with the folder's `.meta`. The main checkout is the entry's `source`, or the one a worktree was added from.

- A copy, not a mount, so a run that rebuilds or rewrites the folder never changes the main checkout. It costs disk once per checkout (`cp --reflink=auto`).
- A copy is not refreshed. Where the checkout holds part of a folder, only the missing subfolders are added.
- A copy that failed or was killed partway is finished by the next run. Until then a `.camp-copy-unfinished` file marks the folders that were being filled file by file.
- Hidden, backup (`~`), `cvs` and `.tmp` names are skipped, as Unity never imports them.
- A failed listing or copy refuses the run and names what is missing.
