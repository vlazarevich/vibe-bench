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
| `up [--live] [--empty \| --workflow]` | Starts whatever is not running and waits until it is ready. |
| `down` | Stops the services and keeps the data. |
| `runner stop`, `start`, `restart` | Controls the runner alone. |
| `ls` | Lists the repository's worktrees with their state and address. |
| `url` | Prints the address. |
| `logs [dashboard\|runner] [-f]` | Shows recent logs, or follows them. |
| `seed [--workflow]` | Adds sample data that is missing. Existing work is never changed. |
| `reset [--empty \| --workflow]` | Deletes the data and returns to the initial state, running again if it was running. |
| `state` | Prints everything the dashboard shows, in a form that can be compared between environments. |
| `scenario list`, `run`, `next`, `status`, `history` | Applies [scenarios](#scenarios) to the current data. |

Services keep running after the terminal or agent session that started them ends. Where systemd manages the user session, each service gets its own scope, because systemd can otherwise stop them with that session.

A running environment does not pick up code changes. Run `down`, then `up`.

## Data

A new environment starts with the sample data. `up --empty` starts without it. That choice, and everything done since, survives restarts and mode switches. Only `reset` deletes it.

The sample data is a fictional benchmark covering the 12 weeks before the day it was loaded: suites with several revisions and every task type, completed, partly failed, failed, and cancelled runs by five simulated models, their files and telemetry, and submitted and unfinished gradings. `scripts/dev/dataset.ts` defines it. Its `DATASET_VERSION` increases whenever its content changes; an environment that holds another version keeps it until `reset`.

It can be prepared in two ways, which show the same state in the application:

| | Direct (default) | `--workflow` |
| --- | --- | --- |
| Suites, runs, and gradings | The server's own operations, in one database transaction | The dashboard's HTTP API |
| Results | Computed by the simulated models' code | Produced by the paired runner and the simulated harnesses |
| Typical time | Seconds | One to two minutes |
| If interrupted | Nothing was added | The next `seed --workflow` continues |

Both then date the records into the past, because the application dates everything when it happens. To compare them, prepare one environment each way and compare what `state` prints. It leaves out random IDs and writes dates relative to the day of loading.

Sample data is only ever written to the environment's own embedded database under `.local/dev/`. No setting can point it at another one.

## Scenarios

A scenario adds a realistic event to whatever the environment holds, one step at a time, so that you can look at the application in between. `scenario list` shows the steps and what each scenario needs.

| Scenario | What happens |
| --- | --- |
| `arriving-results` | A run delivers its first results, waits for you to look, then delivers the rest. |
| `runner-outage` | The runner loses its network, keeps working, and delivers when it returns. |
| `partial-grading` | A second person grades about half of a run and submits it unfinished. |
| `credential-revocation` | The runner's credential is revoked, then the runner pairs again as the same runtime. |
| `execution-failure` | A provider returns errors, a run partly fails, and a repeat succeeds after recovery. |
| `suite-edit` | A suite gets a minor edit, then a new revision. |

```sh
scripts/dev.sh scenario run arriving-results   # first step
scripts/dev.sh scenario run runner-outage      # start another one on top
scripts/dev.sh scenario status                 # what was expected, what happened, what is next
scripts/dev.sh scenario next arriving-results
scripts/dev.sh scenario next runner-outage
```

`run <name> --all` applies every step. Different scenarios can be in progress together, in any order, and can be repeated once finished. They work on either preparation, and on your own suites and runs where these meet the needs.

Each step compares the result with the state before it, including that unrelated records did not change, and exits with 1 if anything differs. If something it needs is missing, it says what and changes nothing. An interrupted step is repeated by `next`, and other steps wait until it is finished. Work that you or the runner do while a step runs is reported as a difference.

`scenario history` shows the initial state (source revision, dataset version, random seed, digest) and each step's inputs, checks, and duration. `--json` prints it for tools. Steps choose suites, runs, and models from the random seed and their position in the history, so the same steps from the same start make the same choices. Changes made between steps are listed, but not how to repeat them.

Scenarios need simulated mode. An outage, provider errors, and held results last until their next step or `reset`, including across restarts. The outage cuts a relay between the runner and the dashboard; `up --live` connects them without it.

## Simulated and live services

| | Simulated (default) | `up --live` |
| --- | --- | --- |
| Codex, Claude Code, OpenCode | `scripts/dev/simulated-harness.mjs` | The harnesses on your `PATH`, with your logins |
| Model catalog | Local, fictional | Artificial Analysis with `ARTIFICIAL_ANALYSIS_API_KEY`, or `VIBE_MODEL_CATALOG_URL` |
| Repository materials | Loopback addresses, and the sample repository | Any address Git can reach |
| Caller's environment | Ignored, including credentials and proxies | Passed to the runner |

**Live runs can cost money.** Starting in live mode also asks the harnesses for their login state and models. `--live` applies to one start; a plain `up` returns to simulation.

Both modes use the same data. Simulated models are named `sim-*`, and their attempts record a `-simulated` harness version, so their results remain recognizable. The sample suites refer to `https://samples.example/field-notes.git`, which Git reads from a local copy in both modes. `DATABASE_URL` and other dashboard settings in your shell or `.env` are ignored in both modes.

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

`scripts/dev.sh` checks the toolchain and dependencies, then runs `scripts/dev/main.ts`. The dashboard and runner are the real applications, started by `services.ts`. `tests/dev-environment.test.ts` and `tests/dev-scenarios.test.ts` run worktrees of a copied repository.

`simulator.ts` decides what simulated models answer. The harness stand-in and direct loading both use it, which keeps the two preparations equal. `seed.ts` holds the order of events they share, `direct.ts` the server operations, `scenarios.ts` the scenarios, and `scenario-engine.ts` their checks and history. `recording/` contains the browser evidence that direct loading attaches; run its `record.ts` after changing the sample page.
