# Camp

A desktop app that runs a team of coding-agent CLIs on your own machine. Agents
appear as characters on an office floor, share a task board, send each other
mail, and are coordinated by a lead agent you talk to.

Camp works with the CLIs and subscriptions you already have, including Claude
Code, Codex, Gemini CLI, Antigravity, Cursor, GitHub Copilot CLI, OpenCode and
others, with your own keys or local models.

**Status:** a personal fork that changes often. There are no published binaries,
so you build it from source.

## Install

You need Node.js 20, a C/C++ toolchain for the `node-pty` native addon (see
[its prerequisites](https://github.com/microsoft/node-pty#dependencies)), and at
least one agent CLI on your `PATH`.

```bash
git clone <this-repository> camp
cd camp
npm install        # rebuilds node-pty for Electron
npm run dev        # run with live reload
```

To package the app, run `npm run dist:linux`, `npm run dist:mac` or
`npm run dist:win`.

## Theme packs and mods

A theme pack changes the office floor: the map, tilesets, cast, speech lines, and
optionally the app's title and logo. Camp has no separate mod system, so a mod is
a theme pack.

Put each pack in its own folder under `themes/` in the app's user-data folder:

```text
<user-data>/themes/<id>/
  manifest.json
  ...the map, tilesets and sprites the manifest names
```

- The `id` is lowercase letters, digits and hyphens, and matches the folder name.
  It cannot reuse a built-in theme's id.
- Every path in the manifest is relative to the pack folder.
- A pack that fails validation is skipped, and the reason is logged to the console.
- Restart the app after adding a pack.

The manifest format is defined and documented in
[`src/shared/themePack.ts`](./src/shared/themePack.ts).

## Documentation

- [Architecture](./docs/ARCHITECTURE.md) and [the hive](./HIVE.md)
- [Design system](./DESIGN.md)
- [Contributing](./CONTRIBUTING.md), [security](./SECURITY.md), [telemetry](./TELEMETRY.md)
- [Changelog](./CHANGELOG.md)

<!-- upstream-credit -->
## Credit and license

Camp is a fork of [Munder Difflin](https://github.com/chaitanyagiri/munder-difflin) by Chaitanya Giri
([@chaitanyagiri](https://github.com/chaitanyagiri)), who wrote the harness Camp
is built on, with the people listed in [CONTRIBUTORS.md](./CONTRIBUTORS.md).
Camp is maintained separately and is not endorsed by the upstream project. Parts
of the app, including its package name, window title and icon, still use the
Munder Difflin name. It is a parody and is not affiliated with NBC's *The Office*.

The source code is under the [MIT License](./LICENSE), Copyright (c) 2026
Chaitanya Giri.

The bundled tilesets are not covered by MIT. They are *Modern Interiors* by
[LimeZu](https://limezu.itch.io/), under the LimeZu Complete Version license.
See [LICENSE-ASSETS](./LICENSE-ASSETS) and
[`ATTRIBUTION.md`](./src/renderer/src/assets/ATTRIBUTION.md).

Also thanks to [`shahar061/the-office`](https://github.com/shahar061/the-office)
for the office tileset and map vendoring, and to Pixi.js, xterm.js, node-pty,
electron-vite and CodeMirror.
<!-- /upstream-credit -->
