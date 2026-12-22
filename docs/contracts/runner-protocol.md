# Runner protocol

The runner is `vibe-runner`. The schemas are in `runtime.ts`, `access.ts`, `configured-runs.ts`, and `work.ts` under `packages/contracts/src`. [Access](access.md) defines pairing, credentials, and revocation. [Configured runs](configured-runs.md) defines run inputs and results.

## Connection

- **WORK-1** The runner initiates every request and opens no inbound listener. The browser never connects to a runner.
- **WORK-2** The runner and dashboard must use the same worker protocol, currently 2. The runner sends its protocol in the `X-Vibe-Protocol` header of every request, and also in claims, reports, and artifact chunks. The dashboard answers any other value with 426 and says which side to update, both protocols, its own version, and where the upgrade guide is. A request without the header is judged by its body alone. A different protocol never consumes an enrollment token, and never prevents a runner from revoking its credential.
- **WORK-28** After a 426 the runner stops with that message and exit code 1 instead of retrying, once any run in progress has finished collecting results. Pairing, unsent results, and other state are kept. `pair status` reports `incompatible version` with the same instructions.
- **WORK-29** Any incompatible change to a worker request or response, including capability registrations, increases the protocol. Runners and dashboards of different releases work together while their protocols are equal.
- **WORK-3** Every request except enrollment needs a runtime credential. IDs in the body identify records but grant nothing, and must belong to that runtime and its assignment.
- **WORK-4** Worker routes reject browser requests. The optional worker-only listener serves the same routes and nothing else.

## Claims

- **WORK-5** A claim assigns one whole run, oldest first. A runtime with an unfinished assignment receives no other run.
- **WORK-6** Repeating a claim ID returns the same assignment or idle receipt, even if new work has arrived. Reusing it with other content conflicts.
- **WORK-7** Attempts execute one at a time, in order.
- **WORK-8** Losing the connection never releases or cancels an assignment. There is no lease, expiry, or reassignment to another runtime.

## Reports and artifacts

- **WORK-9** The runner flushes each preparation, start, and terminal report to disk before sending it, and keeps it until the server acknowledges it.
- **WORK-10** The server stores a report's effect and its receipt in one transaction. An identical repeat returns the receipt. A report ID reused with other content conflicts, and an accepted outcome cannot be replaced.
- **WORK-11** Preparation is accepted before any attempt report. Only one attempt may be started and unfinished at a time. A completed attempt must have been started; a skipped one must not.
- **WORK-12** Artifact bytes travel before the terminal report in chunks. Offsets are multiples of 3,000,000 bytes, and only the last chunk may be shorter. Empty artifacts send none. An identical chunk can be repeated, even after acceptance; different bytes at the same offset conflict.
- **WORK-13** The terminal report lists artifact names, sizes, and SHA-256 digests. The server assembles the listed files, verifies them against the report and the declared outputs, and stores them with the outcome. Unlisted chunks are discarded.
- **WORK-14** An attempt is limited to 32 artifacts and 8,000,000 bytes in total. Every request body stays below 4,100,000 bytes so that serverless hosts accept it.

## Interruption, cancellation, and recovery

- **WORK-15** After a restart, the runner resumes its saved assignment and unsent reports before asking for new work. It resends every chunk, then the report.
- **WORK-16** An attempt that started but has no saved outcome may already have called a model. It is reported as failed because of the interruption and is never launched again.
- **WORK-17** Cancelling a run stops acceptance immediately and keeps outcomes already accepted. The runner learns of it through a heartbeat every two seconds, stops its current process group or browser, and retires the assignment. **Cancelled** therefore does not prove that a disconnected machine has stopped; it stops when it reconnects.
- **WORK-18** Revoking or replacing a credential abandons the unfinished run, discards its staged chunks, and rejects further reports. Accepted outcomes remain.
- **WORK-19** A saved claim from an older protocol is replaced with a new one. Saved reports are not converted: a runner that finds unfinished work from another protocol stops, keeps it, and says how to continue. Finish that run with the versions that started it, or cancel it in the dashboard, after which the runner retires it. Update runners when they are idle.

Known defect: if `SIGTERM` arrives while Chromium is executing a browser scenario, the attempt can be recorded as an ordinary failure and later attempts can continue. See [#29](https://github.com/vlazarevich/vibe-bench/issues/29).

## Execution boundary

- **WORK-20** Harnesses, Git, and check commands are started with argument arrays, never through a shell. Dashboard settings are removed from their environment.
- **WORK-21** A process and its descendants are stopped on completion, timeout, cancellation, or interruption, before the outcome is saved. Harness log output is limited to 2,000,000 bytes per stream.
- **WORK-22** Each attempt has a separate clone, diagnostics directory, and browser context. Task paths, inputs, and outputs must be relative paths inside the workspace. Symbolic links, Git internals, and common credential files are refused.
- **WORK-23** The requested model and settings are passed to the harness unchanged. The observed executable version and model are recorded separately, and stay empty when unknown.

The runner does not delete finished workspaces from its state directory.

## Capabilities

`pair`, `pair probe`, and starting `run` or `run-once` discover tools and upload an observation: hostname, OS, architecture, CPU and memory, installed tool versions, and readiness for each harness. An observation contains no account identifiers and no capacity setting.

| Harness | Source of models |
| --- | --- |
| Codex | The app server's `model/list`, with input modalities |
| Claude Code | SDK control initialization, without a user turn. Resolved IDs replace aliases when supplied |
| OpenCode v1 | Go credential listing and the provider-filtered `models` command |
| OpenCode v2 | The public integration and provider routes, including Console OAuth, then the filtered model listing |

- **WORK-24** Unsupported discovery is reported as unknown. Readiness does not prove that an account may use a model.
- **WORK-25** Discovery and execution use the same executables from `PATH`. A run keeps the paths it started with, including after recovery; a concurrent probe affects later runs only.
- **WORK-26** Observations are immutable and ordered by a sequence that continues from the dashboard's last value, even if local state was erased. A late observation never replaces a newer one, and changed content under a used sequence conflicts.
- **WORK-27** The OS label is `PRETTY_NAME` or `NAME` from `/etc/os-release`, with `VERSION_ID` or `BUILD_ID` appended when the name lacks a version. Without that file it is the Linux kernel release.

Source checkouts report the version `development`; released executables report their tag.

When changing an adapter, check the installed CLI and its official documentation. Fixture tests cover known output shapes, not live access.
