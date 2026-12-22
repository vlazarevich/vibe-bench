# Architecture

Vibe bench authors versioned suites, runs their tasks against configured entrants, and grades the results anonymously. A dashboard process serves the web app and the APIs. PostgreSQL 18 holds all dashboard state. A separate `vibe-runner` executes the work on another machine or the same one, and initiates every connection.

```mermaid
flowchart LR
  Browser[React dashboard and grading] --> Server[Fastify]
  Server --> DB[(PostgreSQL 18)]
  Server -->|optional metadata| Catalog[Model catalog endpoint]
  Runner[vibe-runner] -->|pair, claim, report| Server
  Runner --> Harness[Codex, Claude, OpenCode]
  Runner --> Journal[Private durable state]
```

This page explains where code lives and why the system is shaped this way. Observable behavior is defined in the [contracts](#contracts).

## Decisions

**One TypeScript repository.** The web app, server, runner, and wire schemas change together and are tested together. Zod schemas in `packages/contracts` validate external data and supply the types on both sides of each boundary.

**A static web app and an explicit HTTP API.** Browsers and runners are both API clients. React and Vite build static files that Fastify serves with the API as one deployment. The dashboard needs no server rendering, and runner requests can be tested without the web app.

**Features own their rules, SQL, and tests.** There are no generic service or repository layers. A behavior change usually stays inside one feature module, and `pnpm boundaries` rejects imports that cross application ownership.

**Runners connect outbound.** A runner needs no inbound port, so it works behind NAT and on a laptop. The cost is polling latency. Harness logins and provider credentials stay on the runner's machine.

**Delivery is retried; acceptance happens once.** Runners save work locally before sending it, and the server stores each effect with its receipt in one transaction. This prevents duplicate results. It cannot guarantee that an interrupted model call ran exactly once, so an uncertain attempt is reported as interrupted and never relaunched.

**PostgreSQL is the only server-side store.** Grading, execution, and results need related writes to commit together, and several dashboard processes can share one database. PostgreSQL also provides the locks and immutability triggers that protect history.

**Artifact bytes live in PostgreSQL.** An accepted outcome and its files commit in one transaction, one database backup covers everything, and every deployment option works without configuring object storage. The cost is a larger database and whole files in memory, bounded by an 8,000,000-byte limit per attempt.

**Embedded PostgreSQL is the default.** Without `DATABASE_URL`, the dashboard runs a pinned PostgreSQL 18 package that it owns. Development, tests, and small single-host installations then use the real database engine with nothing to install and no Docker. Tests use the same package with separate directories and ports. Installations that need several dashboard processes, or a host without local disk, use an external database.

**Submitted HTML runs in the viewer's browser.** The server never executes or renders results. A sandboxed frame with an opaque origin isolates them from the dashboard.

## Platforms

Running a component and building it have different requirements.

| Component | To run | To build or develop |
| --- | --- | --- |
| Published `vibe-runner` | Linux x64 with glibc 2.28 or newer. No Node. | Linux x64 with glibc and the exact Node in `.node-version`, which the executable embeds |
| Runner from a source checkout | Linux x64 or arm64 with the development toolchain. CI covers x64 only. | Same |
| Dashboard archive | Linux x64 with glibc and any Node 24 | Linux x64 and the development toolchain |
| Dashboard container | Docker on Linux | Docker; the image pins Node itself |
| Vercel function | Vercel's Node 24 runtime and an external database | Any host that runs the development toolchain |

The development toolchain is the Node version in `.node-version` and the pnpm version in `package.json`. CI reads the same file, and a test keeps the `Dockerfile` equal to it. The `engines` range in `package.json` stays at any Node 24 because it also describes installed dashboards.

## Ownership

| Path | Responsibility |
| --- | --- |
| `packages/contracts/src/suites.ts` | Suite content, draft readiness, ratings, authoring schemas |
| `packages/contracts/src/access.ts` | Pairing enrollment, credentials, private configuration |
| `packages/contracts/src/runtime.ts` | Tool discovery observations and receipts |
| `packages/contracts/src/protocol.ts`, `build.ts` | Protocol header and upgrade instructions, version and commit |
| `packages/contracts/src/configured-runs.ts`, `work.ts`, `task-io.ts` | Run inputs, lifecycle, assignments, outcomes, repository declarations |
| `packages/contracts/src/blind-grading.ts` | Anonymous navigation, result cards, criterion judgments |
| `packages/contracts/src/artifact-viewer.ts` | Result presentations and preview grants |
| `packages/contracts/src/dashboard.ts`, `model-catalog.ts`, `results.ts` | Dashboard projections, catalog metadata, aggregation |
| `apps/server/src/app.ts`, `worker-app.ts`, `worker-routes.ts` | HTTP routes, dashboard and runtime authority, cookies, Origin policy |
| `apps/server/src/http-errors.ts`, `diagnostics.ts` | Request validation, error responses, sanitized failure logs |
| `apps/server/src/db.ts` | Connection pool and ordered transactional migrations |
| `apps/server/src/features/suites.ts` | Immutable suite content, revisions, exact-base saves |
| `apps/server/src/features/access.ts` | Browser sessions, enrollment, revocation, login throttling |
| `apps/server/src/features/runtimes.ts` | Capability observations, sequence ordering, receipts |
| `apps/server/src/features/configured-runs.ts` | Matrix creation, claims, preparation, outcomes, artifact storage |
| `apps/server/src/features/blind-grading.ts`, `grading-viewer-routes.ts` | Session mappings, judgments, anonymous result access |
| `apps/server/src/features/artifact-viewer.ts`, `artifact-viewer-routes.ts`, `media-headers.ts` | Result projection, management result routes, media header checks |
| `apps/server/src/features/html-preview.ts` | Preview grants, bundle file resolution, sandbox policy |
| `apps/server/src/features/results.ts`, `model-catalog.ts` | Submitted-grade queries, cached model metadata |
| `apps/runner/src/cli.ts`, `configuration.ts`, `onboarding.ts` | Commands, pairing, private state, tool discovery |
| `apps/runner/src/execution.ts`, `spool.ts` | Sequential execution, durable reports, recovery |
| `apps/runner/src/materials.ts`, `adapters.ts`, `artifacts.ts`, `browser-scenario.ts` | Checkouts, harness protocols, input capture, collection, browser recording |
| `apps/runner/src/processes/` | Subprocess lifetime and Linux process groups |
| `apps/web/src/` | Runs, suites, runtimes, grading, result viewers, Results |
| `apps/web/src/design-system/` | Design tokens, shared components, local fonts and icons |
| `scripts/serve.ts`, `dashboard-config.ts`, `local-lock.ts` | Dashboard lifecycle, process settings, state lock |
| `scripts/local-database.ts`, `database-worker.ts` | Embedded PostgreSQL lifetime |
| `scripts/dev.sh`, `scripts/dev/` | [Development environments](development.md), sample data, scenarios, simulated harnesses, network, and catalog |
| `scripts/vercel-handler.ts`, `vercel-config.ts`, `build-vercel.mjs` | Vercel function |
| `scripts/build-info.ts`, `release.ts` | Version and commit of a build, release assembly and verification |
| `scripts/build-*.mjs`, `install-*.sh`, `Dockerfile`, `deploy/` | Builds, installers, container, compose, Caddy, and systemd files |

Framework objects and database rows stay in their owning modules. Browser code imports only the management or anonymous schemas it needs.

## Data rules

- Suite content, run snapshots, assignments, preparations, starts, outcomes, artifacts, and submitted gradings are immutable. Database triggers enforce this for stored records.
- A run copies everything it executes. Later suite edits create new content and never change a run.
- Requested settings and observed values are stored separately. A model is never silently substituted.
- Operations that can be repeated carry a request or report ID. The same content returns the first result; different content conflicts.
- Missing data stays missing. An ungraded or skipped judgment is not a zero.

## Dashboard process

`pnpm local` builds the web app and runs `scripts/serve.ts` from source. `pnpm build` bundles that entry point, the migration command, and the database worker into `dist/server`, with paths resolved relative to the bundle. The release archive and container image package the same bundle.

In embedded mode, an abstract Unix socket keyed by the canonical state path prevents two dashboards from owning the same state. A worker process owns PostgreSQL and shuts it down when the dashboard exits or dies. A first initialization that was interrupted is not repaired automatically. With an external database the process keeps no local state and takes no lock.

Startup applies migrations under a PostgreSQL advisory lock, so concurrent processes apply each one once.

The Vercel function runs the same application without a listener. Concurrent cold requests share one initialization, and a failed one is retried by a later request.

## Runner process

The runner keeps credentials and a journal of assignments, reports, and artifacts in a private state directory. It saves each step before sending it, and recovers from that journal after a restart. Every attempt has its own checkout, diagnostics directory, and browser context. Subprocesses run in their own Linux process groups so that descendants stop with them. Attempts run one at a time.

The runner is not a sandbox. A harness can do whatever its own permissions allow on that machine.

## Contracts

- [Suite authoring](contracts/suites.md)
- [Access and pairing](contracts/access.md)
- [Configured runs](contracts/configured-runs.md)
- [Runner protocol](contracts/runner-protocol.md)
- [Artifacts and result viewing](contracts/artifacts-evaluation.md)
- [Blind grading](contracts/blind-grading.md)
- [Results and model catalog](contracts/results.md)
- [Server errors, version, and upgrades](contracts/server-errors.md)

Terms are defined in the [glossary](glossary.md).
