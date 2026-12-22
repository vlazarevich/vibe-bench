# Working on Vibe bench

## Start with the current task

The current task prompt and its GitHub issue supply product requirements, scope, and acceptance criteria. Use repository code, tests, and engineering documentation to understand the system. Do not reconstruct a backlog from old documents or copy task specifications into the repo.

If the task conflicts with an existing contract, identify the conflict. Update the contract and its tests when the task authorizes a behavior change. Ask only when intent remains ambiguous.

Read [architecture.md](docs/architecture.md) to locate the owner, then read the relevant code, contract, and [verification guidance](docs/verification.md). Do not load every document for every task.

Documentation and contracts describe the current system. The schemas in `packages/contracts/src` are authoritative for data shapes. Keep planned work in GitHub issues. Contract rules have IDs such as `AGAIN-1`; refer to them in tests and reviews, and never reuse the ID of a removed rule.

## Workflow

Every change needs an issue, an isolated worktree and branch, and a PR to protected `main`. Follow the [development workflow](docs/agent-workflow.md) for issue type and status, design approval, independent review, acceptance, merge, and cleanup. Only the owner marks an issue Done or closes it as completed. Follow the caller's instructions on what you may do, including any hold on commits, merges, releases, or deployments.

Run and inspect the application with `scripts/dev.sh`, which is offline by default. See [development environments](docs/development.md). Do not use `--live` without explicit authorization.

## Engineering rules

- Keep operations, queries, and tests with the feature that owns their invariants. Avoid generic controller/service/repository layers.
- Validate external data with schemas and infer TypeScript types. Use distinct ID types, discriminated unions, and exhaustive handling.
- Keep framework objects and database rows inside their owning module. Enforce application import boundaries with tooling as code is introduced.
- Preserve immutable execution inputs and prior attempt outcomes. Resolve retries, duplicate reports, and concurrent writes explicitly.
- Keep runner credentials outside attempt workspaces. Construct blind evaluation responses from an explicit schema.
- Test observable behavior using real persistence, HTTP, subprocesses, or browsers where those boundaries matter.
- Distinguish deterministic fixture evidence from actual model access and live harness behavior. Missing access is not a passing test.
- Update affected contracts, navigation, and working commands in the same PR. Generate schema reference from code where possible.
- Keep temporary task notes and generated evidence under ignored `.local/` or `.artifacts/`. Store useful change summaries in PRs, not a second project plan.
