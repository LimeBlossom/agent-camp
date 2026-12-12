Before/after stills of the kanban board (desktop 1440x900, phone 390x844 at 2x) for one source tree.

    node scripts/review-column-still/run.cjs <tree> <out-dir> <label>

<tree> is a checkout with node_modules (a git worktree plus a node_modules symlink). Run once on a commit without the Review column and once with it; both draw the same fixture cards. Desktop bundles TasksKanban for the browser with window.cth stubbed; phone loads the real PHONE_PAGE with a fetch stub carrying the tree's own phoneTasksPanel board.
