# Security Policy

## Scope

Camp is a local-first desktop app. It runs agent CLIs in PTYs and reads and
writes files under the directories you register. Optional features such as the
phone page, webhooks and Slack open network access when you turn them on.

## Supported versions

Security fixes target the `main` branch only.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting:
the **Security** tab of this repository, then **Report a vulnerability**. Include
a description, steps to reproduce, and the impact.

## Notes for reviewers

- Renderer ↔ main IPC goes through a typed `contextBridge` (`window.cth`); the renderer
  has no direct Node access (`nodeIntegration: false`, `contextIsolation: true`).
- All `fs:*` / `git:*` IPC calls are sandboxed and path-validated in the main process,
  rooted at an agent's working directory.
- The hive commits to a local git repo from a **single committer** (the main process);
  agents only write plain files.
