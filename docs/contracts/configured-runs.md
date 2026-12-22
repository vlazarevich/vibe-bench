# Configured runs

The schemas are `configured-runs.ts`, `task-io.ts`, and `work.ts` in `packages/contracts/src`. The [runner protocol](runner-protocol.md) covers claims, delivery, and recovery. Outcomes never create grades; [blind grading](blind-grading.md) is a separate step.

## Creating a run

- **RUN-1** The dashboard takes a suite revision, one registered runtime, and up to 16 entrants. A revision always means its latest saved content, which must be ready for execution. An entrant has a harness, a model the runtime discovered, and an optional effort setting. An offline or busy runtime queues the run.
- **RUN-2** New dashboard runs select all tasks, use live execution, and allow 120 seconds per attempt. The API also accepts task and category subsets, fixture execution, other timeouts, undiscovered model IDs, and a matrix preview.
- **RUN-3** A subset is the union of the chosen tasks and categories, without duplicates, in suite order. A run has at most 1,000 task and entrant combinations.
- **RUN-4** Creation stores the complete suite content, selected task IDs, entrants, runtime, source, and a digest of them. Nothing changes this snapshot afterwards, including suite edits.
- **RUN-5** Repeating a creation request ID returns the original result. Reusing it with other content conflicts.
- **RUN-6** Run numbers are stable and increase. They are labels, not counts, and can have gaps.

## Run again

**Run again** opens the new-run dialog filled in from an earlier run. Nothing starts until it is confirmed. The suite, revision, runtime, and each entrant's harness, model, and effort can be changed first. The live or fixture source and the timeouts of existing entrants cannot.

- **AGAIN-1** It selects the same suite and revision, with the **latest saved content of that revision**. Minor saves made since the original run are therefore included. Later revisions are not.
- **AGAIN-2** It creates a new run with a new snapshot. The original run, its snapshot, and its results stay as they were.
- **AGAIN-3** It keeps the runtime, entrants, requested models, effort, timeouts, and the live or fixture source. A fixture repeat shows a notice.
- **AGAIN-4** If the original run covered every task, the repeat covers every task in the latest content, including added ones. If it covered a subset, the repeat keeps those tasks that still exist. Choosing another suite selects all of its tasks.
- **AGAIN-5** It cannot start while the content is loading, if that content is not ready, if no selected task remains, or if the runtime no longer offers a requested model.

Known defect: after switching to another suite in the new-run dialog, the previous suite's revisions stay selectable until the new ones load. Choosing one can start the previous suite. See [#56](https://github.com/vlazarevich/vibe-bench/issues/56).

## Lifecycle

- **RUN-7** Preparation is recorded once, before any attempt. For repository suites it records the exact commit and the parsed manifest with its digest, and every attempt starts from that commit in its own clone. If preparation fails, no attempt starts.
- **RUN-8** An attempt is queued, assigned, started, or terminal. A terminal outcome is completed, failed, or skipped, and is immutable.
- **RUN-9** A capability known to be missing before the attempt starts produces a skip with a reason. A denial, process error, timeout, or missing required output produces a failure with diagnostics. Other attempts continue.
- **RUN-10** Cancelling stops acceptance and keeps accepted outcomes. A finished run cannot be cancelled. Revoking or replacing the runtime's credential abandons its unfinished run in the same way. See [cancellation](runner-protocol.md#interruption-cancellation-and-recovery).
- **RUN-11** `vibe-runner run` continues with later runs. `vibe-runner run-once` waits for one run, including while the queue is empty, and exits after everything in it is acknowledged.
- **RUN-12** Attempts are not retried automatically, and there is no retry action for a single attempt.

## Repository tasks

Suite materials name a repository URL and ref. Its optional `vibe-bench.json` maps task IDs to inputs, required outputs, browser context, and checks. `RepositoryManifest` defines the format. The suite editor shows each task's key.

```json
{
  "version": 1,
  "tasks": {
    "de973c67-4f66-46e7-bd0f-e1d542452169": {
      "inputs": ["source.txt"],
      "outputs": [],
      "browser": null
    }
  }
}
```

- **REPO-1** Without an entry, image generation must produce `result.png` and HTML tasks must produce `index.html`. Other tasks have no declared files. An entry replaces these defaults entirely.
- **REPO-2** Image editing and image understanding are skipped unless they declare an input image. Browser tasks are skipped unless they declare a starting context. Coding tasks need repository materials.
- **REPO-3** A task's `path` selects a directory inside the checkout. Manifest paths and code diffs are relative to it. Symbolic links, traversal, and Git internals are refused.
- **REPO-4** `checks` holds up to 20 commands as `{name, command, args}`. They run after a coding attempt within the attempt's timeout value, and the result reports how many exited with status zero. They are left out of the prompt, but the repository is visible to the harness, so they are not secret tests.
- **REPO-5** A browser context is a local entry file or an HTTP(S) URL. The harness returns a plan of up to 100 navigation, click, fill, text-check, and screenshot steps. The runner executes it in a fresh Chromium context and records video. Requests to other origins are blocked.

## Captured inputs

The runner saves a task's original input files so that a reviewer can compare a result with what the entrant was given.

| Task kind | Captured as |
| --- | --- |
| Text editing | Text |
| Image editing | Image |
| Image understanding | Image |
| All others | Not captured |

- **INPUT-1** Every file in the task's declared `inputs` is captured, in order, from the attempt's own workspace. Capture happens after the checkout and before the harness starts, so later edits by the harness do not affect it.
- **INPUT-2** Captured files are published with a completed result under neutral names. Failed and skipped attempts publish none.
- **INPUT-3** An input image must be a PNG, JPEG, or WebP that Chromium can decode, with at most 40,000,000 pixels. Otherwise the attempt fails before the harness starts. Text input that is not valid UTF-8 is still captured and offered as a download.
- **INPUT-4** A text-editing task without declared inputs still runs and has nothing captured.
- **INPUT-5** Captured files count toward the attempt's limits of 32 artifacts and 8,000,000 bytes. If they push a result over the limit, the attempt fails.
- **INPUT-6** Management shows captured inputs with each result. Grading shows them once above the results when every completed result has identical inputs, and with each result otherwise. See [anonymous output](blind-grading.md#authority-and-anonymous-output).

## Results and artifacts

| Tasks | Required result |
| --- | --- |
| Text generation, text editing, image understanding | Final answer, stored as `answer.txt` |
| Image generation and editing | At least one declared image |
| Static and interactive HTML | Entry page and the local files it references |
| Coding bugfix and feature | Patch, changed-file list, and final bytes of changed files |
| Browser scenario | WebM recording, requested screenshots, and replay steps |

- **RESULT-1** Every declared output must exist with the declared kind, or the attempt cannot complete.
- **RESULT-2** Collected results are limited to 30 artifacts and 6,000,000 bytes before captured inputs and diagnostics are added.
- **RESULT-3** Browser replay adds a JPEG thumbnail for up to the first 20 steps. The recording, trace, screenshots, and declared outputs take priority, so there can be fewer. Targets longer than 500 characters are cut.
- **RESULT-4** Harness output is kept as diagnostics, separate from the result. Usage and cost are not collected.

[Artifacts and result viewing](artifacts-evaluation.md) covers storage, display, and HTML previews.

## Live and fixture evidence

A live run starts the real harness with the requested model. A fixture run uses the same storage and protocol with a deterministic subprocess and makes no model calls. The source is part of the snapshot and is labeled in the dashboard. Fixture results do not prove model access.
