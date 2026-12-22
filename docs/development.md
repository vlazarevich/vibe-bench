# Development environments

`scripts/dev.sh` runs the dashboard, its embedded database, and one paired runner for the current worktree. Everything is simulated by default: no login, API key, or network access is used. To run the product itself from source, use [`pnpm local`](../README.md#start-the-dashboard).

```sh
scripts/dev.sh up
```

The first `up` installs dependencies, loads sample data, and prints the address once the runner is ready. It needs Linux, Git, and the toolchain pinned by `.node-version` and `package.json`. If those versions are missing and [mise](https://mise.jdx.dev) is installed, the script uses it to get them.

## Commands

Every command acts on its own worktree, needs no input, and can be repeated.

| Command | Result |
| --- | --- |
| `setup` | Installs dependencies and Chromium, and reserves the worktree's address. |
| `up [--live] [--empty]` | Starts whatever is not running and waits until it is ready. |
| `down` | Stops the services and keeps the data. |
| `runner stop`, `start`, `restart` | Controls the runner alone. |
| `ls` | Lists the repository's worktrees with their state and address. |
| `url` | Prints the address. |
| `logs [dashboard\|runner] [-f]` | Shows recent logs, or follows them. |
| `seed` | Adds sample data that is missing. Existing work is never changed. |
| `reset [--empty]` | Deletes the data and returns to the initial state, running again if it was running. |

Services keep running after the terminal or agent session that started them ends. Where systemd manages the user session, each service gets its own scope, because systemd can otherwise stop them with that session.

A running environment does not pick up code changes. Run `down`, then `up`.

## Data

A new environment starts with one sample suite, a finished run by three simulated models, and a submitted grading. `up --empty` starts without them. That choice, and everything done since, survives restarts and mode switches. Only `reset` deletes it.

## Simulated and live services

| | Simulated (default) | `up --live` |
| --- | --- | --- |
| Codex, Claude Code, OpenCode | `scripts/dev/simulated-harness.mjs` | The harnesses on your `PATH`, with your logins |
| Model catalog | Local, fictional | Artificial Analysis with `ARTIFICIAL_ANALYSIS_API_KEY`, or `VIBE_MODEL_CATALOG_URL` |
| Repository materials | Loopback addresses only | Any address Git can reach |
| Caller's environment | Ignored, including credentials and proxies | Passed to the runner |

**Live runs can cost money.** Starting in live mode also asks the harnesses for their login state and models. `--live` applies to one start; a plain `up` returns to simulation.

Both modes use the same data. Simulated models are named `sim-*`, and their attempts record a `-simulated` harness version, so their results remain recognizable. `DATABASE_URL` and other dashboard settings in your shell or `.env` are ignored in both modes.

Runs that have not finished belong to the mode they were created in. A switch is refused while any exist, so that queued simulated work is never sent to a paid provider. Cancel them or let them finish, then retry. After a full stop, the dashboard starts without its runner so that you can cancel them.

Simulation is not a sandbox. A repository task's own checks and a browser task with a remote address run as written.

## Addresses and settings

Each worktree reserves a slot in its `.env`, which fixes its address for as long as the worktree exists.

| File | Contents |
| --- | --- |
| `.env` | `VIBE_DEV_SLOT`, and `VIBE_DEV_PASSWORD` when the address is remote. Created for you. |
| `.local/dev.json` | Optional machine settings. The primary checkout's file applies to every worktree. A worktree's own file replaces it. |
| `.local/dev/` | All state of this environment: database, runner credentials and home, logs. `reset` deletes it. |

Git ignores all three. Without `.local/dev.json`, slot N is `http://127.0.0.1:<4300 + N>` and needs no password.

On a machine with an HTTPS proxy, describe its routes in the primary checkout:

```json
{
  "worktreeOrigin": "https://wt{slot}.dev.example",
  "portBase": 4300,
  "maxSlots": 99,
  "env": {
    "VIBE_DEV_PASSWORD": "one password for every worktree",
    "ARTIFICIAL_ANALYSIS_API_KEY": { "command": "op read 'op://<vault>/<item>/credential'" }
  }
}
```

`env` is optional. Each value is text, or a command whose output is used:

- `VIBE_DEV_PASSWORD` is copied into a worktree's `.env` when it has none. Without it, every worktree gets its own random password. Changing it here does not change existing worktrees: delete the line from their `.env`, then run `down` and `up`. Anyone who knows a shared password can open every worktree's dashboard.
- `ARTIFICIAL_ANALYSIS_API_KEY` and `VIBE_MODEL_CATALOG_URL` are read only by `up --live`, for that start, and are never copied. The shell and the worktree's `.env` take precedence; the primary checkout's `.env` is the last resort.

The proxy must send slot N to `127.0.0.1:<portBase + N>`, keep the public Host, and set `X-Forwarded-For`. The dashboard then accepts only that origin and requires the password from `.env`. The runner uses a separate loopback listener, so it works without the proxy.

Keep machine names, private addresses, and passwords out of commits, issues, and PRs.

## Clean up

Run `scripts/dev.sh down` before removing a worktree. Removing it frees its slot.

## Implementation

`scripts/dev.sh` checks the toolchain and dependencies, then runs `scripts/dev/main.ts`. The dashboard and runner are the real applications, started by `services.ts`. `tests/dev-environment.test.ts` runs two worktrees of a copied repository.
