# Contributing to Camp

Camp is a personal fork. Small, focused changes are the easiest to take. Open an
issue before starting anything large.

This project follows the [Contributor Covenant](./CODE_OF_CONDUCT.md).

## Setup

See [Install](./README.md#install).

If the app fails to start with a "wrong ELF/Mach-O" or `NODE_MODULE_VERSION`
error, run `npm install` again to rebuild `node-pty`.

## Before you open a pull request

- Keep it to one fix, feature or refactor.
- Run `npm run typecheck`, `npm run test:focused` and `npm run build`.
- Add a test for any change in behaviour. A new test should fail without your change.
- New UI follows the tokens in [`DESIGN.md`](./DESIGN.md).
- Keep shared behaviour provider neutral; put CLI-specific logic behind an explicit check.
- Build paths with `path.join`, and expect spaces in them.

## Evidence is mandatory

Every pull request shows a before and an after under the `### Before` and
`### After` headings of the template: screenshots, a recording, or terminal
output. A check enforces this. A maintainer can apply the `no-visual-change`
label when there is nothing to observe.

## Assets

Art you add must be your own or compatibly licensed, and listed in
[`ATTRIBUTION.md`](./src/renderer/src/assets/ATTRIBUTION.md). Keep the LimeZu
credit.

Never put credentials, tokens or private data in a commit.
