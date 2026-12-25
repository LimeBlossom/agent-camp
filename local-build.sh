#!/usr/bin/env bash
# build: package into dist-next. swap: publish a verified Camp package and its
# propose MCP when MD_CAMP_INSTALL_DIR is set, or rotate the legacy dist directories.
set -euo pipefail

# No build waits on a third-party telemetry server (tunnelmole's postinstall POSTs with no timeout).
export TUNNELMOLE_TELEMETRY=0

tip_is_current() {
  [ "$(git -C "$MD_CAMP_EXPECT_REPO" rev-parse --verify refs/heads/lime/local)" = "$MD_BUILD_SHA" ]
}

# A finished build installs while lime/local still contains it: merges land faster than a loaded box builds.
tip_contains_build() {
  git -C "$MD_CAMP_EXPECT_REPO" merge-base --is-ancestor "$MD_BUILD_SHA" refs/heads/lime/local
}

managed_swap() (
  local sha=${MD_BUILD_SHA:-} install image name current previous keep file
  [[ $sha =~ ^[a-f0-9]{40}$ ]] || { echo "local-build: expected a full build SHA" >&2; return 2; }
  install=$(realpath -m -- "$MD_CAMP_INSTALL_DIR")
  mkdir -p -- "$install/builds"
  # The automated job already holds this lock across checkout, build and swap.
  if [ "${MD_CAMP_LOCK_HELD:-}" != 1 ]; then
    exec 9>"$install/.build.lock"
    flock 9
  fi

  local images=()
  shopt -s nullglob
  images=(dist-next/*.AppImage)
  [ "${#images[@]}" -eq 1 ] || { echo "local-build: expected one staged AppImage" >&2; return 2; }
  swap_work=$(mktemp -d "$install/.swap.XXXXXXXX")
  trap 'rm -rf -- "$swap_work"' EXIT
  cp -- "${images[0]}" "$swap_work/image.AppImage"
  chmod +x "$swap_work/image.AppImage"
  (
    cd "$swap_work"
    ./image.AppImage --appimage-extract resources/app.asar
  ) >&2
  node - "$swap_work/squashfs-root/resources/app.asar" "$sha" <<'JS'
const asar = require('@electron/asar');
const [archive, sha] = process.argv.slice(2);
if (asar.extractFile(archive, 'out/camp-build-sha').toString().trim() !== sha) {
  throw new Error('AppImage SHA does not match the requested commit');
}
JS

  # Outside sessions run the propose MCP from propose-mcp/current, so it is staged with the package it was built with.
  local propose staged listed previous_propose dir
  staged="$swap_work/propose"
  [ -f out/main/campProposeMcpServer.js ] || { echo "local-build: the build has no out/main/campProposeMcpServer.js" >&2; return 2; }
  mkdir -- "$staged"
  cp -- out/main/*.js out/main/*.cjs "$staged/"
  # It has to run where it is installed: no node_modules above it and no repo beside it.
  listed=$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' |
    env -u NODE_PATH -u HIVE_ROOT node "$staged/campProposeMcpServer.js" 2>&1) || listed="failed: $listed"
  [[ $listed == *'"propose_card"'* && $listed != failed:* ]] ||
    { echo "local-build: the staged propose MCP does not list its tools when run on its own: $listed" >&2; return 2; }

  # The launcher moves only onto a package that has been started once: hidden, sandboxed away from the live Camp.
  # Exit 77 (not checked, the box too busy) goes back to the build queue, which retries.
  node tools/camp-start-check.cjs "$swap_work/image.AppImage" "$swap_work/start-check" >&2 || return

  image="$install/builds/PokeCamp-$sha.AppImage"
  current="$install/current.AppImage"
  previous=$(realpath -e -- "$current" 2>/dev/null || true)
  if [ -e "$current" ] && [ ! -L "$current" ]; then
    echo "local-build: launcher is not a symlink: $current" >&2
    return 2
  fi
  ln -s -- "$image" "$swap_work/current.AppImage"
  if [ -n "${MD_CAMP_EXPECT_REPO:-}" ] && ! tip_contains_build; then
    return 75
  fi
  mv -Tf -- "$swap_work/image.AppImage" "$image"
  mv -Tf -- "$swap_work/current.AppImage" "$current"

  propose="$install/propose-mcp"
  mkdir -p -- "$propose"
  previous_propose=$(realpath -e -- "$propose/current" 2>/dev/null || true)
  [ -d "$propose/$sha" ] || mv -T -- "$staged" "$propose/$sha"
  ln -s -- "$sha" "$swap_work/propose-current"
  mv -Tf -- "$swap_work/propose-current" "$propose/current"
  for dir in "$propose"/*; do
    [ ! -L "$dir" ] && [[ $(basename -- "$dir") =~ ^[a-f0-9]{40}$ ]] || continue
    [ "$dir" != "$propose/$sha" ] && [ "$dir" != "$previous_propose" ] || continue
    rm -rf -- "$dir" || echo "local-build: could not prune $dir" >&2
  done

  # last-good names the newest package that passed the start check: at this point the one before this install.
  local -A protected=()
  local exe last_good
  last_good=$(realpath -e -- "$install/last-good.AppImage" 2>/dev/null || true)
  [ -z "$last_good" ] || protected[$last_good]=1
  # A running Camp's AppImage runtime executes its image file; a removed image cannot be a rollback.
  for exe in /proc/[0-9]*/exe; do
    exe=$(readlink -- "$exe" 2>/dev/null) || continue
    [[ $exe != "$install/builds/"* ]] || protected[$exe]=1
  done
  ln -s -- "$image" "$swap_work/last-good.AppImage"
  mv -Tf -- "$swap_work/last-good.AppImage" "$install/last-good.AppImage"

  keep=1
  if [ "$previous" != "$image" ] && [[ $previous == "$install/builds/"* ]]; then
    keep=2
  fi
  # Protect the previous launcher target even when it is older than other builds.
  while IFS= read -r -d '' file; do
    name=${file##*/}
    [[ $name =~ ^PokeCamp-[a-f0-9]{40}\.AppImage$ ]] || continue
    [ "$file" != "$image" ] && [ "$file" != "$previous" ] || continue
    [ -z "${protected[$file]:-}" ] || continue
    if [ "$keep" -lt 3 ]; then
      keep=$((keep + 1))
    else
      rm -f -- "$file" || echo "local-build: could not prune $file" >&2
    fi
  done < <(find "$install/builds" -maxdepth 1 -type f -printf '%T@ %p\0' |
    sort -znr | cut -z -d ' ' -f 2-)
)

autobuild() {
  [ "$#" -eq 3 ] || { echo "usage: local-build.sh autobuild REPO SHA INSTALL_DIR" >&2; exit 2; }
  export MD_CAMP_EXPECT_REPO=$1 MD_BUILD_SHA=$2 MD_CAMP_INSTALL_DIR=$3
  # INSTALL_DIR is the repo-level install root (the script appends builds/); <root>/builds would nest builds/builds.
  [ "$(basename -- "${3%/}")" != builds ] || { echo "local-build: INSTALL_DIR must be the install root, not its builds/ folder: $3" >&2; exit 2; }
  [[ $MD_BUILD_SHA =~ ^[a-f0-9]{4,40}$ ]] || { echo "local-build: SHA must be 4-40 lowercase hex digits: $MD_BUILD_SHA" >&2; exit 2; }
  mkdir -p -- "$MD_CAMP_INSTALL_DIR"
  export MD_CAMP_INSTALL_DIR
  MD_CAMP_INSTALL_DIR=$(realpath -- "$MD_CAMP_INSTALL_DIR")
  MD_CAMP_EXPECT_REPO=$(realpath -- "$MD_CAMP_EXPECT_REPO")
  MD_BUILD_SHA=$(git -C "$MD_CAMP_EXPECT_REPO" rev-parse --verify --quiet "$MD_BUILD_SHA^{commit}") ||
    { echo "local-build: no commit in $MD_CAMP_EXPECT_REPO matches SHA $2" >&2; exit 2; }
  export MD_BUILD_SHA
  exec 9>"$MD_CAMP_INSTALL_DIR/.build.lock"
  flock 9
  tip_is_current || exit 75
  local current
  current=$(realpath -e -- "$MD_CAMP_INSTALL_DIR/current.AppImage" 2>/dev/null || true)
  [ "$current" != "$MD_CAMP_INSTALL_DIR/builds/PokeCamp-$MD_BUILD_SHA.AppImage" ] || exit 76

  MD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/pokecamp-build.XXXXXXXX")
  export MD_ROOT MD_CAMP_LOCK_HELD=1
  trap 'rm -rf -- "$MD_ROOT"' EXIT
  git -C "$MD_CAMP_EXPECT_REPO" archive "$MD_BUILD_SHA" | tar -x -C "$MD_ROOT"
  cd "$MD_ROOT"
  npm ci --no-audit --no-fund
  bash ./local-build.sh build
  bash ./local-build.sh swap
}

running() {
  [ -n "${MD_RUNNING:-}" ] && return $((1 - MD_RUNNING))
  pgrep -f '[.]mount_[^/]*/(camp|munder-difflin|poke-camp)' >/dev/null
}

if [ "${1:-}" = autobuild ]; then
  shift
  autobuild "$@"
  exit
fi

ROOT=${MD_ROOT:-$HOME/src/munder-difflin}
cd "$ROOT"
case ${1:-} in
  install-launcher)
    install -D -m 755 tools/munder-difflin "$HOME/.local/bin/munder-difflin"
    restart_link="$HOME/.local/bin/camp-restart"
    restart_target="$PWD/tools/camp-restart"
    ln -sfT -- "$restart_target" "$restart_link"
    ;;
  launch)
    shift
    export CAMP_REPO_PATH="$PWD"
    exec "$HOME/.local/bin/munder-difflin" "$@" ;;
  build)
    run() { if [ -n "${MD_DRY:-}" ]; then echo "$*"; else "$@"; fi; }
    config=(--config electron-builder.local.yml)
    if [ -n "${MD_BUILD_SHA:-}" ]; then
      [[ $MD_BUILD_SHA =~ ^[a-f0-9]{40}$ ]] || { echo "local-build: build SHA must be the full 40-character commit: $MD_BUILD_SHA" >&2; exit 2; }
      config=(--config electron-builder.camp.yml)
    fi
    run npm run typecheck
    run env -u POSTHOG_KEY -u POSTHOG_HOST npm run build
    if [ -n "${MD_BUILD_SHA:-}" ] && [ -z "${MD_DRY:-}" ]; then
      printf '%s\n' "$MD_BUILD_SHA" > out/camp-build-sha
    fi
    run npx electron-builder --linux AppImage --publish never "${config[@]}" --config.directories.output=dist-next ;;
  swap)
    [ -d dist-next ] || { echo "no dist-next to swap in" >&2; exit 2; }
    if [ -n "${MD_CAMP_INSTALL_DIR:-}" ]; then
      managed_swap
      exit
    fi
    if running; then echo "local-build: the app is running from dist; close it first." >&2; exit 3; fi
    rm -rf dist-prev; [ -d dist ] && mv dist dist-prev; mv dist-next dist ;;
  *) echo "usage: local-build.sh build|swap|autobuild|install-launcher|launch [args...]" >&2; exit 2 ;;
esac
