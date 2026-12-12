Headless still of the Wrap Up dialog at max content (5 waited names, 2 excused), plus a bounds guard.
Run `node scripts/wrapup-still/run.cjs <out-dir>`: bundles entry.tsx with esbuild, wraps the markup in a page
linking the design CSS, screenshots it with headless Chrome, and exits 1 when any button leaves the dialog panel.
