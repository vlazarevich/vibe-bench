#!/usr/bin/env bash
# Development environment for this worktree. See docs/development.md.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/dev.sh <command>

  setup                      Install dependencies and prepare worktree settings.
  up [--live] [--empty | --workflow]
                             Start the dashboard and runner and wait until they are ready.
                             External services are simulated unless --live is given.
                             The first start loads sample data unless --empty is given.
                             With --workflow, the runner produces it instead.
  down                       Stop the services. Data is kept.
  runner stop|start|restart  Control the runner while the dashboard keeps running.
  ls                         List this repository's environments.
  url                        Print this environment's address.
  logs [dashboard|runner] [-f]
                             Show recent logs, or follow them with -f.
  seed [--workflow]          Add missing sample data. Existing work is kept.
  reset [--empty | --workflow]
                             Delete this environment's data and return to the initial state.
  state                      Print everything the dashboard shows, in a form that can be compared
                             between environments.
  scenario list              Show the scenarios and what they need.
  scenario run <name> [--all]
                             Apply a scenario's first step, or all of them.
  scenario next [name]       Apply the next step of a scenario in progress.
  scenario status            Show progress, expectations, and differences.
  scenario history [--json]  Show the initial state and every step so far.
USAGE
}

fail() { echo "dev: $*" >&2; exit 1; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
command=${1:-}
case $command in
  setup | up | down | runner | ls | url | logs | seed | reset | state | scenario) ;;
  help | -h | --help) usage; exit ;;
  *) usage >&2; exit 2 ;;
esac

node_version=$(cat "$root/.node-version")
pnpm_version=$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' "$root/package.json")
cd "$root"
install=
if [[ $command == setup ]]; then install=1
elif [[ $command == up || $command == reset ]] && ! cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml; then install=1
elif [[ ! -d node_modules/zod ]]; then fail "Dependencies are missing. Run scripts/dev.sh setup."
fi

node_ready() { [[ $(node -v 2>/dev/null) == v24.* ]]; }
pnpm_ready() { [[ -z $install || $(pnpm -v 2>/dev/null) == "$pnpm_version" ]]; }
if ! { node_ready && pnpm_ready; }; then
  if [[ -z ${VIBE_DEV_TOOLCHAIN:-} ]] && command -v mise >/dev/null; then
    VIBE_DEV_TOOLCHAIN=1 exec mise x "node@$node_version" "pnpm@$pnpm_version" -- "$root/scripts/dev.sh" "$@"
  fi
  node_ready || fail "Node 24 is required. Install $node_version, the version in .node-version."
  fail "pnpm $pnpm_version is required, for example through corepack enable."
fi
if [[ $install ]]; then
  CI=true pnpm install --frozen-lockfile >&2
  # The runner checks images and records browser tasks with this Chromium.
  pnpm exec playwright install chromium >&2
fi
exec node --import tsx scripts/dev/main.ts "$@"
