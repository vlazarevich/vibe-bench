# Glossary

| Term | Meaning |
| --- | --- |
| Suite | A named collection of categories, tasks, criteria, and materials configuration |
| Revision | A version label the author chooses when saving. A minor save keeps the label; a revision save increments it |
| Content version | One immutable saved suite definition. A revision can have several; the dashboard shows the latest |
| Task | A prompt with a kind, assigned criteria, and an optional repository directory |
| Materials | The repository and ref a suite's tasks use, if any |
| Entrant | The harness, requested model, and settings being evaluated |
| Runtime | A paired machine running `vibe-runner` |
| Run | Execution of selected tasks by selected entrants from one immutable snapshot |
| Attempt | One execution of a task by an entrant within a run |
| Assignment | A runtime's authority to execute and report one run |
| Preparation | The recorded repository commit and manifest used by every attempt in a run |
| Outcome | An attempt's accepted terminal report: completed, failed, or skipped |
| Artifact | A file published with an outcome, either result content or diagnostics |
| Captured input | A task's original input file, saved before the harness runs and published with the result |
| Grading session | One reviewer's anonymous view of a run's results, with fixed card order |
| Judgment | A saved selection for one result and one criterion |
| Grade | The 0–100 value derived from a judgment |
