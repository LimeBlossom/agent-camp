Headless still of the agent pane header with a long card title (no Electron, no display).
Bundle entry.tsx with esbuild (--bundle --platform=node --jsx=automatic, aliases @=src/renderer/src and @shared=src/shared, .css=empty, .png/.svg=dataurl), run with W=<width> node for the markup,
wrap it in a page linking src/renderer/src/design/global.css, then google-chrome --headless=new --no-sandbox --user-data-dir=<tmp> --allow-file-access-from-files --screenshot.
The header row is mirrored from AgentDetailPanel; card link, badge and buttons are the real components.
