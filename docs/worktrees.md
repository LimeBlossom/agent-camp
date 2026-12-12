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
- For each listed folder the checkout lacks (or has empty), the Unity broker bind-mounts the main checkout's copy writable for that run. Unity rewrites `.meta` files on import; those rewrites land in the main checkout's gitignored folders.
- To prevent concurrent writes from corrupting shared asset files, the broker serializes the Unity runs it starts per `source` repo (two clones sharing a `source`, or a clone and its `source` checkout itself, queue behind each other; runs on different sources still run concurrently).
- A clone run that mounts from a `source` also waits while a Unity the broker did not start has that `source` open (an editor whose project path is the `source`, or `Temp/UnityLockfile` there while any Unity runs); the agent gets one queued notice. The check runs when the run starts: an editor opened on the `source` after that is not stopped, so close the editor before queueing runs that mount from it.
- The broker creates the mount point and removes only the mount points it created, so a folder the checkout already had is never removed.
- A listed folder the main checkout lacks refuses the run and names the folder.
