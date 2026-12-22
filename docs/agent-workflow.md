# Development workflow

This workflow applies to every change, by people and agents. Match the effort to the change; stages can overlap or repeat. Follow the caller's instructions on scope, holds, and who may merge, release, or deploy. This document grants no such authorization.

## Track the issue

Find the GitHub issue for the task, or create one before implementation, even for a spontaneous request. Describe the purpose, scope, relevant exclusions, and acceptance criteria. Keep meaningful progress, decisions, acceptance evidence, and outcomes there, not in the repository. Temporary working notes belong under ignored `.local/`.

Set GitHub's own **Type** when creating the issue: Feature, Improvement, Bug, Research, Process, or Task. Keep its **Status** accurate:

| Status | When |
| --- | --- |
| Backlog | Not planned yet |
| Todo | Planned |
| In progress | From the start of work until deployment, including after the merge |
| In review | Deployed, and waiting for the owner to confirm it in production |
| Done | Confirmed in production. Only the owner sets this or closes an issue as completed. |

Not planned and Duplicate are for issues that will not be done, not steps toward Done. Assign a milestone when the issue is included in a release.

```sh
gh issue create --type Improvement --title '<title>' --body-file <file>
gh api -X PATCH 'repos/{owner}/{repo}/issues/<number>' -f status='In progress' --jq '[.type.name, .status.name]'
gh issue edit <number> --milestone '<release>'
```

The second command prints the type and status now set. A new issue starts in Backlog.

Issues, PRs, and comments are public. Leave out credentials, private details, and local paths.

## Prepare

Work in a separate Git worktree for each task, on a branch such as `feat/<description>` or `fix/<description>` created from current `main`. Each worktree keeps its own `.local/` state, `.artifacts/`, and [development environment](development.md); start it with `scripts/dev.sh up`.

Check the existing behavior and the relevant contract. Investigate bugs from evidence. If the request is ambiguous, ask for the specific decision instead of inventing product policy.

## Get design approval when needed

Get approval before implementing a new page, view, interaction concept, control type, or decorative element, or a substantial change to appearance, flow, or layout. A new page needs approval even if it uses existing components. Present the proposal in the form that best shows its appearance and interactions.

Otherwise proceed without approval. Examples are reusing a filter, rearranging a few widgets, or adding a setting with a familiar control.

## Implement and open a PR

Keep the PR focused on one verifiable outcome. Update affected contracts, tests, and guidance in the same PR. Run `pnpm check:fast` while working and `pnpm check:affected` before review, and demonstrate the requested behavior. [Verification](verification.md) explains what each covers.

Reference the issue with `Refs #<number>`. Do not use closing keywords such as `Fixes` or `Closes`; neither merging nor deployment may close the issue. Describe the behavior, the verification, and anything unverified. No template is required. Distinguish deterministic fixtures from live evidence.

## Review independently

Every change needs a reviewer other than its builder. For agent reviews, prefer a different model family. Give the reviewer the requirements, revision, and diff, and let them draw their own conclusions.

Each finding states its severity and a concrete failure case. Fix it, or dismiss it with a documented reason. Escalate unresolved product decisions. Record the reviewed commit and the resolution on the PR. Request another review if later changes add substantial behavior or risk.

GitHub requires no approval count, so confirm the review yourself before merging.

## Hand off for acceptance

Acceptance checks the result against the issue and contracts, independently of the builder. [Complete verification](verification.md#evidence) of the final revision comes first, and both required checks must pass on it: `verify (Linux x64)` and `container smoke (ubuntu)`. A missing, skipped, or cancelled check is not a pass.

Leave the worktree and its development environment running. Hand off the issue, branch, reviewed commit, review resolution, check results, application address and prepared data where relevant, verification steps, and known limitations.

The acceptor records the revision checked, what they observed, and what remains uncertain, then accepts, requests corrections, or escalates. Record the acceptance on the PR and on each issue it references.

## Merge

Merge the accepted revision once the caller's instructions allow it. If `main` has advanced since verification, check the combined result first.

Use a merge commit by default. Rebase merging is allowed; squash merging is disabled. Guard against a changed head:

```sh
gh pr merge <number> --merge --match-head-commit <accepted-head-sha>
```

Do not bypass branch protection or failed checks with administrator privileges. Confirm that the PR merged; a pending auto-merge is not a completed merge.

## Finish and clean up

After the merge, record the outcome on the issue and leave it open and In progress. After its deployment, record the deployed version and move it to In review. The owner confirms it in production, then sets Done.

After the last step you are authorized to do, coordinate cleanup with whoever still uses the environment. Run `scripts/dev.sh down`, then remove the worktree and branch. Whoever or whatever created the worktree removes it.

[Releases](releases.md) and [deployments](deployment.md) need their own authorization and are tracked separately. Merging a change does not authorize either.

## Report blocks

Record missing access, ambiguous requirements, or unavailable services with sanitized evidence and the next action needed. Continue independent work where possible.
